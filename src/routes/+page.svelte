<script lang="ts">
  import { onMount, tick } from 'svelte';
  import { Chat } from '@ai-sdk/svelte'; // your existing SDK import
  import type { UIMessage, UIMessagePart } from 'ai';

  // --- Chat client (SSR-safe instantiation) ---
  let chat: any = null;
  onMount(() => {
    // instantiate the Chat client on the client only
    chat = new Chat({});
  });

  // --- UI state ---
  let input = '';
  let isSending = false;
  let isStreaming = false;
  let lastUserMessage: UIMessage | null = null;
  let errorMsg: string | null = null;
  let progress = 0;
  let abortController: AbortController | null = null;
  let messagesContainer: HTMLDivElement | null = null;

  // --- Helpers (rendering / safety) ---
  function escapeHtml(s: string) {
    if (!s) return '';
    return s
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;')
      .replaceAll('"', '&quot;')
      .replaceAll("'", '&#39;');
  }

  function getMessageText(msg: UIMessage) {
    if (!msg.parts) return '';
    return msg.parts
      .filter((p: UIMessagePart) => p.type === 'text')
      .map((p: any) => p.text || '')
      .join('');
  }

  function isAssistantStreaming(msg: UIMessage) {
    if (msg.role !== 'assistant') return false;
    const lastPart = msg.parts?.[msg.parts.length - 1];
    if (!lastPart) return false;
    // the SDK marks streaming in parts or meta — handle both as recommended in docs
    return !!(lastPart.streaming || (msg.meta && msg.meta.streaming));
  }

  // --- Auto-scroll watcher (robust) ---
  // Waits for the DOM update (tick) and uses requestAnimationFrame so scrolling happens
  // after the browser render. This follows the SDK guidance for reacting to last message.
  $: (async () => {
    if (!messagesContainer || !chat) return;
    const last = chat.messages?.[chat.messages.length - 1];
    if (!last) return;
    await tick();
    requestAnimationFrame(() => {
      messagesContainer.scrollTop = messagesContainer.scrollHeight;
    });
  })();

  // --- Sending flow (preserve your logic; add streaming wait & error handling) ---
  async function handleSend() {
    if (!input.trim() || !chat) return;
    errorMsg = null;

    const uiMessage: UIMessage = {
      role: 'user',
      parts: [{ type: 'text', text: input.trim() }],
      createdAt: Date.now(),
      // id will be generated client-side by the SDK unless you configured server-side IDs
    } as unknown as UIMessage;

    lastUserMessage = uiMessage;
    isSending = true;
    isStreaming = false;
    progress = 10;
    abortController = new AbortController();

    try {
      // sendMessage may take options in newer SDK versions (e.g., { signal })
      const sendPromise = chat.sendMessage(uiMessage /*, { signal: abortController.signal } */);

      // race abort with stream promise (preserve your abort behavior)
      await Promise.race([
        sendPromise,
        new Promise((_, reject) => {
          abortController!.signal.addEventListener('abort', () => reject(new Error('aborted')));
        }),
      ]);

      progress = 35;
      await waitForStreamToFinish(); // ensures isStreaming accurately reflects streaming completion
      progress = 100;
      setTimeout(() => (progress = 0), 400);
    } catch (err: any) {
      if (err?.message === 'aborted') errorMsg = 'Generation stopped by user.';
      else errorMsg = String(err?.message ?? err) || 'Unknown error sending message';
      // If the SDK appended a partial assistant message, you may choose to remove it on error.
      // Example: remove incomplete assistant messages to keep UI consistent (see docs on error handling).
      try {
        if (chat?.messages) {
          // remove last assistant if it's in 'streaming' state and error occurred
          const last = chat.messages[chat.messages.length - 1];
          if (last?.role === 'assistant' && isAssistantStreaming(last)) {
            // SDK may provide setMessages or similar; do a defensive cleanup if available
            if (typeof chat.removeMessage === 'function' && last.id) {
              chat.removeMessage(last.id);
            }
          }
        }
      } catch (e) {}
    } finally {
      isSending = false;
      isStreaming = false;
      abortController = null;
      input = '';
    }
  }

  async function waitForStreamToFinish(timeoutMs = 20000) {
    const start = Date.now();
    isStreaming = true;
    while (true) {
      const msgs = chat?.messages ?? [];
      const assistant = msgs.slice().reverse().find((m: UIMessage) => m.role === 'assistant');
      if (!assistant) {
        await sleep(100);
      } else {
        if (!isAssistantStreaming(assistant)) break;
        await sleep(150);
      }
      if (Date.now() - start > timeoutMs) {
        isStreaming = false;
        throw new Error('Stream timeout');
      }
    }
    isStreaming = false;
  }

  function sleep(ms: number) { return new Promise(resolve => setTimeout(resolve, ms)); }

  function handleStop() {
    if (abortController) {
      abortController.abort();
      abortController = null;
      isSending = false;
      isStreaming = false;
      progress = 0;
    } else {
      // fallback to SDK-provided cancel if available
      if ((chat as any)?.cancel) {
        try { (chat as any).cancel(); } catch (_) {}
      }
      isSending = false;
      isStreaming = false;
      progress = 0;
    }
  }

  async function handleRetry() {
    if (!lastUserMessage) return;
    input = lastUserMessage.parts?.map((p: any) => p.text).join(' ') ?? '';
    await sleep(100);
    await handleSend();
  }

  function onKeydown(e: KeyboardEvent) {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      handleSend();
    }
  }

  // --- UI helpers for rendering parts & tools ---
  function renderPart(part: UIMessagePart, index: number) {
    // text
    if (part.type === 'text') {
      return `<div>${escapeHtml(part.text || '').replace(/\n/g, '<br/>')}</div>`;
    }

    // images / media
    if (part.type === 'file' && part.mediaType?.startsWith('image/')) {
      // part.url is expected per SDK docs
      return `<img src="${part.url}" alt="${escapeHtml(part.filename || 'image')}" style="max-width:320px;border-radius:8px"/>`;
    }

    // typed tool parts (tool-<name>) and dynamic-tool
    if (typeof part.type === 'string' && (part.type.startsWith('tool-') || part.type === 'dynamic-tool')) {
      // dynamic-tool rendering: show step state & input/output as JSON
      const toolName = (part as any).toolName || part.type.replace(/^tool-/, '');
      const state = (part as any).state || 'unknown';
      const content = JSON.stringify(part, null, 2);
      return `<div class="tool-part"><strong>Tool: ${escapeHtml(toolName)}</strong> <em>(${escapeHtml(state)})</em><pre>${escapeHtml(content)}</pre></div>`;
    }

    // data parts (streaming custom data) — reconcile by id
    if (part.type && part.type.startsWith('data-')) {
      return `<div class="data-part"><pre>${escapeHtml(JSON.stringify(part, null, 2))}</pre></div>`;
    }

    // fallback: show JSON for unknown part types
    return `<div class="small">${escapeHtml(JSON.stringify(part))}</div>`;
  }

  // streaming indicator derived state
  $: streamingIndicator = isStreaming || isSending;

  // --- optional: persistence helpers (follow docs for message persistence) ---
  // The UI can call your API to save/load chats. The SDK provides toUIMessageStreamResponse
  // hooks server-side which call onFinish for saving messages. See the docs for full server examples. :contentReference[oaicite:6]{index=6}
  async function saveChatToServer(chatId: string) {
    if (!chat) return;
    try {
      await fetch('/api/chat/save', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chatId, messages: chat.messages }),
      });
    } catch (e) { console.error('Failed to save chat', e); }
  }
</script>

<style>
  .chat-wrap { max-width:900px; margin:24px auto; display:grid; grid-template-rows:1fr auto; height:calc(100vh - 120px); gap:12px; }
  .messages { background:#f8fafc; border:1px solid #e6eef7; padding:12px; border-radius:8px; overflow:auto; }
  .message { padding:10px; margin-bottom:10px; border-radius:8px; display:flex; flex-direction:column; }
  .message.user { align-self:flex-end; background:#0f172a; color:white; max-width:78%; }
  .message.assistant { align-self:flex-start; background:white; border:1px solid #e2e8f0; color:#0b1220; max-width:78%; }
  .meta { font-size:12px; color:#60708a; margin-top:6px; }
  .input-row { display:flex; gap:8px; align-items:center; }
  textarea { width:100%; min-height:56px; padding:10px; border-radius:8px; border:1px solid #d1dbe6; resize:vertical; font-size:15px; font-family:inherit; }
  button.primary { background:#0b5cff; color:white; border:none; padding:10px 14px; border-radius:8px; cursor:pointer; font-weight:600; }
  button.ghost { background:transparent; border:1px solid #c7d3ee; padding:8px 10px; border-radius:8px; cursor:pointer; }
  .status-bar { display:flex; gap:12px; align-items:center; margin-bottom:8px; }
  .progress { height:6px; width:100%; background:#eaf0ff; border-radius:6px; overflow:hidden; }
  .progress > div { height:100%; background:linear-gradient(90deg,#0b5cff,#0bbf9c); width:0%; transition:width 200ms linear; }
  .spinner { width:14px; height:14px; border-radius:50%; border:2px solid rgba(0,0,0,0.08); border-top-color:rgba(11,92,255,1); animation:spin 0.8s linear infinite; }
  @keyframes spin { to { transform: rotate(360deg); } }
  pre.tool-json { white-space:pre-wrap; background:#0b1220; color:#e6eef7; padding:10px; border-radius:6px; margin-top:8px; font-size:13px; }
  .error { background:#fff4f6; color:#7b1d1d; padding:8px; border-radius:6px; margin-bottom:8px; border:1px solid #f3c7c9; }
  .small { font-size:13px; color:#65788d; }
  .tool-part pre, .data-part pre { background:#f3f7fb; padding:8px; border-radius:6px; overflow:auto; }
</style>

<div class="chat-wrap">
  <div class="messages" bind:this={messagesContainer} role="log" aria-live="polite">
    {#if errorMsg}
      <div class="error">{errorMsg}</div>
    {/if}

    {#if chat}
      {#each chat.messages as msg (msg.id || msg.createdAt)}
        <div class="message {msg.role === 'user' ? 'user' : 'assistant'}" aria-label={msg.role}>
          <div class="body">
            {#each msg.parts as part, i}
              {@html renderPart(part, i)}
            {/each}
          </div>

          <div class="meta">
            <span>{new Date(msg.createdAt || Date.now()).toLocaleString()}</span>
            {#if msg.role === 'assistant'}
              {#if isAssistantStreaming(msg)}
                <span> — streaming…</span>
              {:else}
                <span> — done</span>
              {/if}
            {/if}

            <!-- render metadata if present (e.g., token usage) -->
            {#if msg.metadata?.totalUsage}
              <div class="small">Tokens: {msg.metadata.totalUsage.totalTokens}</div>
            {/if}
          </div>
        </div>
      {/each}
    {:else}
      <div class="small" style="padding:12px;color:#51607a">Initializing chat client…</div>
    {/if}

    {#if streamingIndicator}
      <div class="message assistant" aria-hidden="true">
        <div style="display:flex;gap:8px;align-items:center">
          <div class="spinner" aria-hidden="true"></div>
          <div class="small">Assistant is typing…</div>
        </div>
      </div>
    {/if}
  </div>

  <div>
    <div class="status-bar">
      <div style="width:280px">
        <div class="progress"><div style="width: {Math.max(5, progress)}%"></div></div>
      </div>

      {#if isSending}
        <button class="ghost" on:click={handleStop}>Stop</button>
      {:else}
        <button class="ghost" on:click={handleRetry} disabled={!lastUserMessage}>Retry</button>
      {/if}

      <div style="margin-left:auto" class="small">Shortcuts: Enter = send, Shift+Enter = newline</div>
    </div>

    <form on:submit|preventDefault={handleSend} class="input-row" aria-label="composer">
      <textarea
        bind:value={input}
        placeholder="Ask about a stock, call a tool, or type anything..."
        on:keydown={onKeydown}
        aria-label="Message"
      ></textarea>

      <div style="display:flex;flex-direction:column;gap:8px">
        <button type="submit" class="primary" disabled={isSending || !input.trim()}>
          {isSending ? 'Sending…' : 'Send'}
        </button>
        <button type="button" class="ghost" on:click={() => { input=''; }}>
          Clear
        </button>
      </div>
    </form>
  </div>
</div>
