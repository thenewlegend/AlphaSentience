<script lang="ts">
  import { onMount } from 'svelte';
  import { Chat } from '@ai-sdk/svelte';
  import type { UIMessage } from 'ai';

  // DON'T construct Chat on the server — create it only on the client
  let chat: any = null;
  onMount(() => {
    chat = new Chat();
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

  // helper moved here
  function escapeHtml(s: string) {
    if (!s) return '';
    return s
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;')
      .replaceAll('"', '&quot;')
      .replaceAll("'", '&#39;');
  }

  // The rest of your helper functions remain the same,
  // but when referencing chat.messages, guard with `chat` existing.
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

  async function handleSend() {
    if (!input.trim() || !chat) return;
    errorMsg = null;
    const uiMessage = { role: 'user', parts: [{ type: 'text', text: input.trim() }], createdAt: Date.now() } as UIMessage;
    lastUserMessage = uiMessage;
    isSending = true;
    isStreaming = false;
    progress = 10;
    abortController = new AbortController();

    try {
      // If your Chat.sendMessage accepts options with { signal }, pass it here; otherwise omit.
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

  // Auto-scroll reactive: only when chat exists
  $: if (messagesContainer && chat) {
    setTimeout(() => { messagesContainer.scrollTop = messagesContainer.scrollHeight; }, 0);
  }
</script>

<!-- ...your styles... -->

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
              {:else if part.type === 'tool_result' || part.type === 'tool'}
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
      <!-- Render a lightweight placeholder while Chat client initializes on the client -->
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
    <!-- status bar omitted for brevity; keep as before -->
    <form on:submit|preventDefault={handleSend} class="input-row">
      <!-- IMPORTANT: don't self-close textarea -->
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
