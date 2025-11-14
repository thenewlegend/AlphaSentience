// src/routes/api/chat/+server.ts
// Gemini + AlphaVantage integration with MCP-if-available, fallback-to-REST tools.
// Returns a streaming UI response compatible with @ai-sdk/svelte Chat client.
import { json } from '@sveltejs/kit';
import { streamText, convertToModelMessages, tool, stepCountIs } from 'ai';
import type { UIMessage } from 'ai';
import { z } from 'zod';
import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { GOOGLE_GENERATIVE_AI_API_KEY, ALPHA_MCP_URL, ALPHA_VANTAGE_API_KEY } from '$env/static/private';

// Server-side provider factory
const google = createGoogleGenerativeAI({
  apiKey: GOOGLE_GENERATIVE_AI_API_KEY,
});

// helper to create provider-backed model instance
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
      const text = await res.text();
      throw new Error(`AlphaVantage HTTP ${res.status}: ${text}`);
    }
    return res.json();
  }

  return {
    global_quote: tool({
      description: 'Get latest quote (Alpha Vantage GLOBAL_QUOTE).',
      inputSchema: symbolSchema,
      execute: async ({ symbol }) => {
        const data = await fetchAV({ function: 'GLOBAL_QUOTE', symbol });
        return { raw: data, normalized: data['Global Quote'] ?? data };
      },
    }),
    time_series_daily: tool({
      description: 'Get daily time series (Alpha Vantage TIME_SERIES_DAILY).',
      inputSchema: seriesSchema,
      execute: async ({ symbol, outputsize = 'compact' }) => {
        const data = await fetchAV({ function: 'TIME_SERIES_DAILY', symbol, outputsize });
        return { raw: data, timeSeries: data['Time Series (Daily)'] ?? data };
      },
    }),
    symbol_search: tool({
      description: 'Search symbols (Alpha Vantage SYMBOL_SEARCH).',
      inputSchema: z.object({ keywords: z.string().min(1) }),
      execute: async ({ keywords }) => {
        const data = await fetchAV({ function: 'SYMBOL_SEARCH', keywords });
        return { raw: data, matches: data.bestMatches ?? data };
      },
    }),
  };
}

export async function POST({ request }) {
  // Basic env checks
  if (!GOOGLE_GENERATIVE_AI_API_KEY) {
    return json({ ok: false, error: 'Missing GOOGLE_GENERATIVE_AI_API_KEY' }, { status: 500 });
  }

  // Parse incoming UI messages (defensive)
  const payload = (await request.json().catch(() => ({}))) as { messages?: UIMessage[] };
  const messages = Array.isArray(payload.messages) ? payload.messages : [];

  let tools: Record<string, any> | undefined;
  let mcpClient: { close?: () => Promise<void> } | undefined;

  try {
    // Attempt dynamic import of MCP adapter. This avoids hard failure when the package is not installed.
    // The MCP docs recommend HTTP or SSE transports and closing the client after stream finishes. :contentReference[oaicite:5]{index=5}
    const mcpModule = await import('@ai-sdk/mcp').catch(() => null);

    if (mcpModule && typeof mcpModule.experimental_createMCPClient === 'function' && ALPHA_MCP_URL) {
      mcpClient = await mcpModule.experimental_createMCPClient({
        transport: {
          type: 'http',
          url: ALPHA_MCP_URL,
        },
      });

      // Schema-discovery: fetch available tools from MCP server (can be filtered by category).
      tools = await mcpClient.tools?.();
    } else {
      // Fallback to REST tools (works without MCP adapter)
      tools = makeAlphaVantageRestTools(ALPHA_VANTAGE_API_KEY);
    }
  } catch (err) {
    // On any error using MCP, fallback to REST tools
    tools = makeAlphaVantageRestTools(ALPHA_VANTAGE_API_KEY);
  }

  tools = tools ?? {};

  // Stream the model response and expose tools so model can call them. Close MCP client on finish.
  const result = streamText({
    model: geminiModel('gemini-2.5-flash'),
    messages: convertToModelMessages(messages),
    tools,
    stopWhen: stepCountIs(5),
    providerOptions: {
      google: { thinkingConfig: { thinkingBudget: 8192, includeThoughts: false } },
    },
    onFinish: async () => {
      try {
        if (mcpClient?.close) await mcpClient.close();
      } catch (_) {
        // ignore
      }
    },
  });

  // Return the streaming UI-compatible response (the Svelte Chat client expects this). :contentReference[oaicite:6]{index=6}
  return result.toUIMessageStreamResponse();
}
