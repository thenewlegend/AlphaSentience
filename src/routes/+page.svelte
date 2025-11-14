<script lang="ts">
  import { onMount } from 'svelte';
  import { Chat } from '@ai-sdk/svelte';
  import type { UIMessage } from 'ai';

  // SSR-safe: instantiate Chat only on the client (onMount)
  let chat: any = null;
  onMount(() => {
    chat = new Chat({});
  });

  // UI state
  let input = '';
  let isSending = false;
  let isStreaming = false;
  let lastUserMessage: UIMessage | null = null;
  let errorMsg: string | null = null;
  let progress = 0;
  let abortController: AbortController | null = null;
  let messagesContainer: HTMLDivElement | null = null;

  // Helper: escape HTML for safe display (we convert \n to <br/> later)
  function escapeHtml(s: string) {
    if (!s) return '';
    return s
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;')
      .replaceAll('"', '&quot;')
      .replaceAll("'", '&#39;');
  }

  // Defensive streaming detection
  function isAssistantStreaming(msg: UIMessage) {
    if (msg.role !== 'assistant') return false;
    const lastPart = msg.parts?.[msg.parts.length - 1];
    if (!lastPart) return false;
    return !!(lastPart.streaming || (msg.meta && msg.meta.streaming));
  }

  function getMessageText(msg: UIMessage) {
    if (!msg.parts) return '';
    return msg.parts.filter(p => p.type === 'text').map(p => p.text || '').join('');
  }

  // auto-scroll when messages update (only when chat is ready)
  $: if (messagesContainer && chat) {
    requestAnimationFrame(() => {
      messagesContainer.scrollTop = messagesContainer.scrollHeight;
    });
  }

  async function handleSend() {
    if (!input.trim() || !chat) return;
    errorMsg = null;

    const uiMessage = {
      role: 'user',
      parts: [{ type: 'text', text: input.trim() }],
      createdAt: Date.now(),
    } as UIMessage;

    lastUserMessage = uiMessage;
    isSending = true;
    isStreaming = false;
    progress = 10;
    abortController = new AbortController();

    try {
      // The Chat.sendMessage API may accept options in some SDK versions (e.g. { signal }).
      // If your installed SDK supports that, pass abortController.signal here.
      const sendPromise = chat.sendMessage(uiMessage /*, { signal: abortController.signal } */);

      await Promise.race([
        sendPromise,
        new Promise((_, reject) => {
          abortController!.signal.addEventListener('abort', () => reject(new Error('aborted')));
        }),
      ]);

      progress = 35;
      await waitForStreamToFinish();
      progress = 100;
      setTimeout(() => (progress = 0), 400);
    } catch (err: any) {
      if (err?.message === 'aborted') errorMsg = 'Generation stopped by user.';
      else errorMsg = String(err?.message ?? err) || 'Unknown error sending message';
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
    input = lastUserMessage.parts?.map(p => p.text).join(' ') ?? '';
    await sleep(100);
    await handleSend();
  }

  function onKeydown(e: KeyboardEvent) {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      handleSend();
    }
  }

  $: streamingIndicator = isStreaming || isSending;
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
</style>

<div class="chat-wrap">
  <div class="messages" bind:this={messagesContainer}>
    {#if errorMsg}
      <div class="error">{errorMsg}</div>
    {/if}

    {#if chat}
      {#each chat.messages as msg (msg.id || msg.createdAt)}
        <div class="message {msg.role === 'user' ? 'user' : 'assistant'}">
          <div class="body">
            {#each msg.parts as part}
              {#if part.type === 'text'}
                <div>{@html escapeHtml(part.text).replace(/\n/g, '<br/>')}</div>
              {:else if part.type && part.type.startsWith('tool')}
                <pre class="tool-json">{JSON.stringify(part, null, 2)}</pre>
              {:else}
                <div class="small">{JSON.stringify(part)}</div>
              {/if}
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
          </div>
        </div>
      {/each}
    {:else}
      <div class="small" style="padding:12px;color:#51607a">Initializing chat client…</div>
    {/if}

    {#if streamingIndicator}
      <div class="message assistant">
        <div style="display:flex;gap:8px;align-items:center">
          <div class="spinner"></div>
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

    <form on:submit|preventDefault={handleSend} class="input-row">
      <textarea
        bind:value={input}
        placeholder="Ask about a stock (e.g. “Analyze AAPL for the last 7 days”)"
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
