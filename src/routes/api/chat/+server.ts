// src/routes/api/chat/+server.ts
// Gemini + AlphaVantage integration with MCP-if-available, fallback-to-REST tools.
// Returns a streaming UI response compatible with @ai-sdk/svelte Chat client.

import type { RequestEvent } from '@sveltejs/kit';
import { json } from '@sveltejs/kit';
import { streamText, convertToModelMessages, tool, stepCountIs } from 'ai';
import type { UIMessage } from 'ai';
import { z } from 'zod';
import { createGoogleGenerativeAI } from '@ai-sdk/google';
import {
  GOOGLE_GENERATIVE_AI_API_KEY,
  ALPHA_MCP_URL,
  ALPHA_VANTAGE_API_KEY,
} from '$env/static/private';

// Defensive: ensure required env is present
if (!GOOGLE_GENERATIVE_AI_API_KEY) {
  // keep this at module-init time so developer notices misconfiguration immediately during deploy
  console.warn('Missing GOOGLE_GENERATIVE_AI_API_KEY - requests will fail at runtime if not provided.');
}

// Provider factory for Google / Gemini models
const google = createGoogleGenerativeAI({
  apiKey: GOOGLE_GENERATIVE_AI_API_KEY,
});
function geminiModel(id = 'gemini-2.5-flash') {
  return google(id);
}

/**
 * REST fallback tools for Alpha Vantage (if @ai-sdk/mcp is not installed).
 * Implemented: GLOBAL_QUOTE, TIME_SERIES_DAILY, SYMBOL_SEARCH.
 */
function makeAlphaVantageRestTools(apiKey?: string) {
  const symbolSchema = z.object({ symbol: z.string().min(1).describe('Ticker symbol') });
  const seriesSchema = z.object({
    symbol: z.string().min(1).describe('Ticker symbol'),
    outputsize: z.enum(['compact', 'full']).optional().describe('compact = last 100 days; full = full history'),
  });

  async function fetchAV(params: Record<string, string>) {
    if (!apiKey) throw new Error('Missing ALPHA_VANTAGE_API_KEY for REST fallback tools');
    const url = new URL('https://www.alphavantage.co/query');
    Object.entries(params).forEach(([k, v]) => url.searchParams.set(k, v));
    url.searchParams.set('apikey', apiKey);
    const res = await fetch(url.toString());
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`AlphaVantage HTTP ${res.status}: ${text}`);
    }
    return res.json();
  }

  return {
    global_quote: tool({
      description: 'Get latest quote (Alpha Vantage GLOBAL_QUOTE).',
      inputSchema: symbolSchema,
      execute: async ({ symbol }: { symbol: string }) => {
        const data = await fetchAV({ function: 'GLOBAL_QUOTE', symbol });
        return { raw: data, normalized: data['Global Quote'] ?? data };
      },
    }),
    time_series_daily: tool({
      description: 'Get daily time series (Alpha Vantage TIME_SERIES_DAILY).',
      inputSchema: seriesSchema,
      execute: async ({ symbol, outputsize = 'compact' }: { symbol: string; outputsize?: 'compact' | 'full' }) => {
        const data = await fetchAV({ function: 'TIME_SERIES_DAILY', symbol, outputsize });
        return { raw: data, timeSeries: data['Time Series (Daily)'] ?? data };
      },
    }),
    symbol_search: tool({
      description: 'Search symbols (Alpha Vantage SYMBOL_SEARCH).',
      inputSchema: z.object({ keywords: z.string().min(1) }),
      execute: async ({ keywords }: { keywords: string }) => {
        const data = await fetchAV({ function: 'SYMBOL_SEARCH', keywords });
        return { raw: data, matches: data.bestMatches ?? data };
      },
    }),
  };
}

/**
 * POST handler — returns a streaming UI-compatible response for the Svelte Chat client.
 */
export const POST = async (event: RequestEvent) => {
  // Minimal sanity check for provider presence
  if (!GOOGLE_GENERATIVE_AI_API_KEY) {
    return json({ ok: false, error: 'Missing GOOGLE_GENERATIVE_AI_API_KEY' }, { status: 500 });
  }

  // Parse incoming UI messages safely
  let payload: unknown;
  try {
    payload = await event.request.json();
  } catch {
    payload = {};
  }
  const messages = (payload && typeof payload === 'object' && Array.isArray((payload as any).messages))
    ? ((payload as any).messages as UIMessage[])
    : [];

  let tools: Record<string, any> | undefined;
  let mcpClient: { close?: () => Promise<void>; tools?: () => Promise<any> } | undefined;

  try {
    // Try dynamic import of MCP adapter — optional dependency
    const mcpModule = await import('@ai-sdk/mcp').catch(() => null);

    if (mcpModule && typeof mcpModule.experimental_createMCPClient === 'function' && ALPHA_MCP_URL) {
      // Create MCP client backed by HTTP transport (MCP server url from env)
      mcpClient = await mcpModule.experimental_createMCPClient({
        transport: {
          type: 'http',
          url: ALPHA_MCP_URL,
        },
      });

      // If MCP server supports .tools(), fetch declared tools and convert to the expected shape.
      // The MCP API surface may already return tool factory objects compatible with `ai.tool`.
      // We defensively accept either a map or an array and normalize to an object map.
      const discovered = await (mcpClient.tools?.() ?? Promise.resolve(undefined));
      if (discovered) {
        // If MCP returns an array of tools, convert to map keyed by tool name
        if (Array.isArray(discovered)) {
          tools = {};
          for (const t of discovered) {
            if (t?.name) tools[t.name] = t;
          }
        } else {
          // assume it's already a map
          tools = discovered;
        }
      } else {
        // If MCP didn't return tools, fallback to REST
        tools = makeAlphaVantageRestTools(ALPHA_VANTAGE_API_KEY);
      }
    } else {
      // No MCP available or not configured — use REST fallback
      tools = makeAlphaVantageRestTools(ALPHA_VANTAGE_API_KEY);
    }
  } catch (err) {
    // On any failure (import, runtime) fall back to REST tools and continue.
    console.warn('MCP integration failed; falling back to REST tools.', err);
    tools = makeAlphaVantageRestTools(ALPHA_VANTAGE_API_KEY);
  }

  tools = tools ?? {};

  // Build the streaming response using the model and toolset.
  // stopWhen: stop after a small number of internal reasoning steps to avoid runaway chain-of-thought exposure.
  const stream = streamText({
    model: geminiModel('gemini-2.5-flash'),
    messages: convertToModelMessages(messages),
    tools,
    stopWhen: stepCountIs(5), // stop when model's internal step count reaches 5 (defensive)
    providerOptions: {
      google: { thinkingConfig: { thinkingBudget: 8192, includeThoughts: false } },
    },
    onFinish: async () => {
      // Always attempt to gracefully close MCP client if opened
      try {
        if (mcpClient?.close) await mcpClient.close();
      } catch (closeErr) {
        console.warn('Failed to close MCP client cleanly', closeErr);
      }
    },
  });

  // This returns a Response that streams UI-compatible messages the Svelte Chat client expects.
  return stream.toUIMessageStreamResponse();
};
