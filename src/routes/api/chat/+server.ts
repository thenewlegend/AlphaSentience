// src/routes/api/chat/+server.ts
import { json } from '@sveltejs/kit';
import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { experimental_createMCPClient as createMCPClient } from '@ai-sdk/mcp';
import { streamText, convertToModelMessages } from 'ai';
import type { UIMessage } from 'ai';
import { GOOGLE_GENERATIVE_AI_API_KEY, ALPHA_MCP_URL } from '$env/static/private';

// --- provider (server-side) ---
const google = createGoogleGenerativeAI({
  apiKey: GOOGLE_GENERATIVE_AI_API_KEY,
  // optionally pass baseURL or other provider options here
});

// helper to create a provider-backed model instance
function geminiModel(id = 'gemini-2.5-flash') {
  return google(id);
}

export async function POST({ request }) {
  // Basic sanity / env checks
  if (!GOOGLE_GENERATIVE_AI_API_KEY) {
    return json({ ok: false, error: 'Missing GOOGLE_GENERATIVE_AI_API_KEY' }, { status: 500 });
  }
  if (!ALPHA_MCP_URL) {
    return json({ ok: false, error: 'Missing ALPHA_MCP_URL (Alpha Vantage MCP endpoint)' }, { status: 500 });
  }

  // Parse incoming chat UI messages
  const payload = (await request.json().catch(() => ({}))) as { messages?: UIMessage[] };
  const messages = Array.isArray(payload.messages) ? payload.messages : [];

  // Create an MCP client pointed to Alpha Vantage MCP.
  // We recommend storing ALPHA_MCP_URL in env (see note below).
  const mcpClient = await createMCPClient({
    transport: {
      type: 'http',
      url: ALPHA_MCP_URL,
      // optional: if the MCP server requires a header authorization instead
      // headers: { Authorization: `Bearer ${process.env.ALPHA_MCP_API_KEY}` },
    },
  });

  // Load tools from the MCP server.
  // You can optionally request a categories filter to limit which tools are fetched.
  // The Alpha Vantage MCP exposes categories like core_stock_apis and alpha_intelligence.
  const tools = await mcpClient.tools({
    // If you want all tools, omit schemas / categories.
    // categories: ['core_stock_apis', 'alpha_intelligence'],
  });

  // If you prefer to select specific tools with explicit schemas (type-safety),
  // see the MCP docs / schema approach. For now we use discovery to keep it simple.
  // The tools object is compatible with ai.generateText/streamText tools parameter.
  // See MCP docs for details. :contentReference[oaicite:2]{index=2} :contentReference[oaicite:3]{index=3}

  // Build the streaming call. We pass the MCP-provided tools so Gemini can call them.
  const result = streamText({
    model: geminiModel('gemini-2.5-flash'),
    messages: convertToModelMessages(messages),
    // expose MCP tools to the model so it can call, e.g. GLOBAL_QUOTE or TIME_SERIES_DAILY
    tools,
    providerOptions: {
      google: {
        // tune thinking config if desired
        thinkingConfig: { thinkingBudget: 8192, includeThoughts: false },
      },
    },
    // ensure we close the MCP client when the generation finishes
    onFinish: async () => {
      try {
        await mcpClient.close();
      } catch (e) {
        // swallow close errors (but you can log them)
        // console.error('Error closing MCP client', e);
      }
    },
  });

  // `toUIMessageStreamResponse` returns a Response streaming the ai-sdk UI format
  return result.toUIMessageStreamResponse();
}
