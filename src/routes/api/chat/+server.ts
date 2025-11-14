// src/routes/api/chat/+server.ts
// Robust Gemini + AlphaVantage integration with MCP-if-available, fallback-to-REST tools.
import { json } from '@sveltejs/kit';
import { streamText, convertToModelMessages, tool, stepCountIs } from 'ai';
import type { UIMessage } from 'ai';
import { z } from 'zod';
import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { GOOGLE_GENERATIVE_AI_API_KEY, ALPHA_MCP_URL, ALPHA_VANTAGE_API_KEY } from '$env/static/private';

const google = createGoogleGenerativeAI({
  apiKey: GOOGLE_GENERATIVE_AI_API_KEY,
});

// helper to create a provider-backed model instance
function geminiModel(id = 'gemini-2.5-flash') {
  return google(id);
}

/**
 * Build fallback REST tools for Alpha Vantage in case @ai-sdk/mcp is not installed.
 * We implement a small subset: GLOBAL_QUOTE and TIME_SERIES_DAILY (compact)
 */
function makeAlphaVantageRestTools(apiKey?: string) {
  // input schemas
  const symbolSchema = z.object({ symbol: z.string().min(1).describe('Ticker symbol, e.g. AAPL') });
  const seriesSchema = z.object({
    symbol: z.string().min(1).describe('Ticker symbol, e.g. AAPL'),
    outputsize: z.enum(['compact', 'full']).optional().describe('compact = last 100 days; full = full history'),
  });

  // helper fetch
  async function fetchAV(params: Record<string, string>) {
    if (!apiKey) throw new Error('Missing ALPHA_VANTAGE_API_KEY for REST fallback tools');
    const url = new URL('https://www.alphavantage.co/query');
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    url.searchParams.set('apikey', apiKey);
    const res = await fetch(url.toString());
    if (!res.ok) {
      const text = await res.text();
      throw new Error(`AlphaVantage HTTP ${res.status}: ${text}`);
    }
    const data = await res.json();
    return data;
  }

  return {
    // GLOBAL_QUOTE -> realtime quote summary
    global_quote: tool({
      description: 'Get latest quote for a symbol (Alpha Vantage GLOBAL_QUOTE). Returns structured quote info.',
      inputSchema: symbolSchema,
      execute: async ({ symbol }) => {
        const data = await fetchAV({ function: 'GLOBAL_QUOTE', symbol });
        // Alpha Vantage returns { "Global Quote": { "01. symbol": "AAPL", ... } }
        return { raw: data, normalized: data['Global Quote'] ?? data };
      },
    }),
    // TIME_SERIES_DAILY -> daily series (compact/full)
    time_series_daily: tool({
      description: 'Get daily time series for a symbol (Alpha Vantage TIME_SERIES_DAILY).',
      inputSchema: seriesSchema,
      execute: async ({ symbol, outputsize = 'compact' }) => {
        const data = await fetchAV({ function: 'TIME_SERIES_DAILY', symbol, outputsize });
        const series = data['Time Series (Daily)'] ?? data['Time Series (Daily)'] ?? data;
        return { raw: data, timeSeries: series };
      },
    }),
    // SYMBOL_SEARCH -> symbol search helper
    symbol_search: tool({
      description: 'Search for symbol by keywords (Alpha Vantage SYMBOL_SEARCH).',
      inputSchema: z.object({ keywords: z.string().min(1) }),
      execute: async ({ keywords }) => {
        const data = await fetchAV({ function: 'SYMBOL_SEARCH', keywords });
        return { raw: data, matches: data.bestMatches ?? data };
      },
    }),
  };
}

export async function POST({ request }) {
  // sanity env checks
  if (!GOOGLE_GENERATIVE_AI_API_KEY) {
    return json({ ok: false, error: 'Missing GOOGLE_GENERATIVE_AI_API_KEY' }, { status: 500 });
  }

  // parse body safely
  const payload = (await request.json().catch(() => ({}))) as { messages?: UIMessage[] };
  const messages = Array.isArray(payload.messages) ? payload.messages : [];

  // Attempt to load MCP client and tools dynamically.
  // If @ai-sdk/mcp is not installed or fails, fall back to explicit REST tools.
  let tools: Record<string, any> | undefined;
  let mcpClient: { close?: () => Promise<void> } | undefined;

  try {
    // dynamic import to avoid module-not-found at build-time when not installed
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const mcpModule = await import('@ai-sdk/mcp').catch(() => null);
    if (mcpModule && typeof mcpModule.experimental_createMCPClient === 'function' && ALPHA_MCP_URL) {
      // create MCP client using HTTP transport
      mcpClient = await mcpModule.experimental_createMCPClient({
        transport: {
          type: 'http',
          url: ALPHA_MCP_URL,
        },
      });

      // retrieve tools from MCP server (discovery mode)
      // many MCP servers list many tools — optionally filter on client side if needed
      tools = await mcpClient.tools?.() ?? undefined;
    } else {
      // MCP module missing or ALPHA_MCP_URL not set — fallback to REST
      tools = makeAlphaVantageRestTools(ALPHA_VANTAGE_API_KEY);
    }
  } catch (e) {
    // fallback to REST tools on any error
    tools = makeAlphaVantageRestTools(ALPHA_VANTAGE_API_KEY);
  }

  // Final guard: if no tools available, at least set empty object so model can still reply.
  tools = tools ?? {};

  // Build streamText call. We use a modest stepCount to allow multi-step tool calls.
  const result = streamText({
    model: geminiModel('gemini-2.5-flash'),
    messages: convertToModelMessages(messages),
    tools,
    stopWhen: stepCountIs(5),
    providerOptions: {
      google: {
        thinkingConfig: { thinkingBudget: 8192, includeThoughts: false },
      },
    },
    onFinish: async () => {
      // close MCP client if used
      try {
        if (mcpClient?.close) await mcpClient.close();
      } catch (_) {
        // swallow
      }
    },
  });

  // streamable response compatible with the ai-sdk/svelte Chat client
  return result.toUIMessageStreamResponse();
}
