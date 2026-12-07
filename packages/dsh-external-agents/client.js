/**
 * Client half of `@malipetek/dsh-external-agents`.
 *
 * Projects `plugin:dsh-external-agents/tool` session records into native DSH
 * `tool-call` conversation nodes so external agents (Claude Code, Devin,
 * opencode, Antigravity) render their tool calls with DSH's own native tool
 * rows (Bash, Read, Edit, Write, Grep, Glob, Web, Generic) inside the turn's
 * collapsible Process disclosure — never inside the chat response text and
 * never wrapped in fake "Think" boxes.
 *
 * @module @malipetek/dsh-external-agents/client
 */
window.__ModuleLoader__.load({
  id: '@malipetek/dsh-external-agents',
  factory() {
    /** Session plugin record type written by the host half. */
    const TOOL_RECORD_TYPE = 'plugin:dsh-external-agents/tool';

    /**
     * Minimal `PartialArguments`-compatible view over a plain arguments object.
     *
     * `dsh-client-ui-tool` and `dsh-client-ui-chat` read tool arguments through
     * this interface (`has`, `complete`, `text`, `value`, `keys`, `closed`,
     * `stringLength`, `stringExceeds`, `textPrefix`, `refresh`, `settle`).
     */
    class SimplePartialArguments {
      constructor(object) {
        this.object = object !== null && typeof object === 'object' && !Array.isArray(object) ? object : {};
        this.sealed = true;
      }

      static fromObject(value) {
        return new SimplePartialArguments(value);
      }

      get isSealed() {
        return true;
      }

      get invalid() {
        return false;
      }

      closed() {
        return true;
      }

      keys() {
        return Object.keys(this.object);
      }

      has(key) {
        return Object.hasOwn(this.object, key);
      }

      complete(key) {
        return Object.hasOwn(this.object, key);
      }

      value(key) {
        return Object.hasOwn(this.object, key) ? this.object[key] : undefined;
      }

      text(key) {
        const entry = this.value(key);
        return typeof entry === 'string' ? entry : undefined;
      }

      textPrefix(key, maxLength) {
        const entry = this.text(key);
        if (entry === undefined) return undefined;
        return entry.slice(0, Math.max(0, Math.floor(maxLength)));
      }

      stringLength(key) {
        const entry = this.text(key);
        return entry === undefined ? undefined : entry.length;
      }

      stringExceeds(key, maxLength) {
        const length = this.stringLength(key);
        return length !== undefined && length > Math.max(0, Math.floor(maxLength));
      }

      refresh() {
        return false;
      }

      settle() {
        return this;
      }
    }

    /**
     * Return a non-empty trimmed string, or undefined.
     * @param value - candidate value.
     */
    function nonEmptyString(value) {
      return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
    }

    /**
     * Strip a leading prefix pattern from a title when something remains.
     * @param title - raw tool title.
     * @param pattern - prefix regex.
     */
    function stripPrefix(title, pattern) {
      if (!title) return undefined;
      const stripped = title.replace(pattern, '').trim();
      return stripped.length > 0 && stripped !== title ? stripped : undefined;
    }

    /**
     * Check whether a string is just a generic tool label rather than a command.
     * @param value - candidate command or label.
     */
    function isGenericShellLabel(value) {
      return /^(?:bash|terminal|shell|run[\s_-]*command|execute|exec[\s_-]*command)$/i.test(value);
    }

    /**
     * Normalize an external agent's merged tool record into DSH's native tool
     * name, arguments, and optional metadata so `dsh-client-ui-tool` renders
     * the right native row (Bash, Read, Edit, Write, Grep, Glob, Web, Generic).
     *
     * @param state - accumulated tool state across `plugin:dsh-external-agents/tool` events.
     * @returns `{ name, args, argsRaw, meta }`.
     */
    function normalizeExternalTool(state) {
      const title = nonEmptyString(state.title) ?? '';
      const kind = nonEmptyString(state.kind) ?? '';
      const rawInput = state.rawInput !== null && typeof state.rawInput === 'object' && !Array.isArray(state.rawInput)
        ? state.rawInput
        : {};
      const locationPath = Array.isArray(state.locations) ? nonEmptyString(state.locations[0]?.path) : undefined;
      const diffs = Array.isArray(state.diffs) && state.diffs.length > 0 ? state.diffs : undefined;
      const filePath = nonEmptyString(rawInput.file_path)
        ?? nonEmptyString(rawInput.path)
        ?? nonEmptyString(diffs?.[0]?.path)
        ?? locationPath;

      let name;
      let args;
      let meta;

      // 1. Web search / Web fetch (checked before generic search/read).
      if (/^web[\s_-]*search\b/i.test(title)) {
        name = 'web_search';
        const query = nonEmptyString(rawInput.query) ?? stripPrefix(title, /^web[\s_-]*search[:\s·-]*/i) ?? title;
        args = { ...rawInput, ...(query ? { query } : {}) };
      } else if (kind === 'fetch' || nonEmptyString(rawInput.url) !== undefined || /^(?:web[\s_-]*)?fetch\b/i.test(title)) {
        name = 'web_fetch';
        const url = nonEmptyString(rawInput.url) ?? stripPrefix(title, /^(?:web[\s_-]*)?fetch[:\s·-]*/i);
        args = { ...rawInput, ...(url ? { url } : {}) };
      } else if (
        // 2. Shell / Bash / Terminal commands.
        kind === 'execute'
        || nonEmptyString(rawInput.command) !== undefined
        || nonEmptyString(rawInput.cmd) !== undefined
        || /^(?:bash|terminal|shell|run[\s_-]*command|execute|exec[\s_-]*command)\b/i.test(title)
      ) {
        name = 'bash';
        const command = nonEmptyString(rawInput.command)
          ?? nonEmptyString(rawInput.cmd)
          ?? stripPrefix(title, /^(?:bash|terminal|shell|run[\s_-]*command|execute|exec[\s_-]*command)[:\s·-]*/i)
          ?? (!isGenericShellLabel(title) ? title : undefined)
          ?? title
          ?? 'command';
        // `dsh-client-ui-tool`'s `shellCall()` requires a non-empty `description`
        // to render the expandable terminal output card instead of treating it as
        // a persistent shell call.
        const description = nonEmptyString(rawInput.description) ?? command;
        args = { ...rawInput, command, description };
      } else if (
        // 3. File edits (diff-capable).
        kind === 'edit'
        || typeof rawInput.old_string === 'string'
        || typeof rawInput.old_str === 'string'
        || diffs !== undefined
        || /^(?:edit|multiedit|replace|patch|str_replace)\b/i.test(title)
      ) {
        name = 'edit';
        const resolvedPath = filePath ?? stripPrefix(title, /^(?:edit|multiedit|replace|patch|str_replace)(?:\s+file)?[:\s·-]*/i);
        args = { ...rawInput, ...(resolvedPath ? { file_path: resolvedPath } : {}) };
        const resolvedDiffs = diffs ?? (
          resolvedPath && (typeof rawInput.old_string === 'string' || typeof rawInput.new_string === 'string')
            ? [{
              path: resolvedPath,
              oldText: typeof rawInput.old_string === 'string' ? rawInput.old_string : null,
              newText: typeof rawInput.new_string === 'string' ? rawInput.new_string : '',
            }]
            : undefined
        );
        if (resolvedPath || resolvedDiffs) {
          meta = {
            ...(resolvedPath ? { path: resolvedPath } : {}),
            ...(resolvedDiffs ? { diffs: resolvedDiffs } : {}),
          };
        }
      } else if (
        // 4. File writes.
        /^(?:write|create|save)(?:\s|$|_)/i.test(title) && !/^write_stdin\b/i.test(title)
      ) {
        name = 'write';
        const resolvedPath = filePath ?? stripPrefix(title, /^(?:write|create|save)(?:\s+file)?[:\s·-]*/i);
        args = { ...rawInput, ...(resolvedPath ? { file_path: resolvedPath } : {}) };
        if (resolvedPath) meta = { path: resolvedPath };
      } else if (
        // 5. File reads.
        kind === 'read' || /^(?:read|view[\s_-]*file|cat)\b/i.test(title)
      ) {
        name = 'read';
        const resolvedPath = filePath ?? stripPrefix(title, /^(?:read(?:\s+file)?|view[\s_-]*file|cat)[:\s·-]*/i);
        args = { ...rawInput, ...(resolvedPath ? { file_path: resolvedPath } : {}) };
        if (resolvedPath) meta = { path: resolvedPath };
      } else if (/^(?:glob|find[\s_-]*by[\s_-]*name|list[\s_-]*dir|ls)\b/i.test(title)) {
        // 6. File / pattern search.
        name = 'glob';
        const pattern = nonEmptyString(rawInput.pattern)
          ?? nonEmptyString(rawInput.glob)
          ?? nonEmptyString(rawInput.path)
          ?? stripPrefix(title, /^(?:glob|find[\s_-]*by[\s_-]*name|list[\s_-]*dir|ls)[:\s·-]*/i)
          ?? title;
        args = { ...rawInput, ...(pattern ? { pattern } : {}) };
      } else if (kind === 'search' || /^(?:grep|search|ripgrep|find[\s_-]*in[\s_-]*files)\b/i.test(title)) {
        name = 'grep';
        const pattern = nonEmptyString(rawInput.pattern)
          ?? nonEmptyString(rawInput.query)
          ?? stripPrefix(title, /^(?:grep|search|ripgrep|find[\s_-]*in[\s_-]*files)[:\s·-]*/i)
          ?? title;
        args = { ...rawInput, ...(pattern ? { pattern } : {}) };
      } else {
        // 7. Generic tool (MCP tools, delegate, etc.).
        name = title || kind || 'tool';
        args = rawInput;
      }

      let argsRaw = '{}';
      try {
        argsRaw = JSON.stringify(args);
      } catch {
        argsRaw = '{}';
      }
      return { name, args, argsRaw, meta };
    }

    /**
     * Merge one `plugin:dsh-external-agents/tool` event onto accumulated state.
     * @param previous - prior state for this `callId`, or undefined.
     * @param match - matched conversation event entry.
     */
    function reduceToolEvent(previous, match) {
      const event = match.event;
      const data = event.data && typeof event.data === 'object' ? event.data : {};
      const callId = nonEmptyString(data.callId) ?? String(event.seq);
      const title = nonEmptyString(data.title) ?? previous?.title ?? '';
      const kind = nonEmptyString(data.kind) ?? previous?.kind;
      const incomingRaw = data.rawInput !== null && typeof data.rawInput === 'object' && !Array.isArray(data.rawInput)
        ? data.rawInput
        : undefined;
      const rawInput = incomingRaw && Object.keys(incomingRaw).length > 0
        ? { ...(previous?.rawInput ?? {}), ...incomingRaw }
        : (previous?.rawInput ?? {});
      const locations = Array.isArray(data.locations) && data.locations.length > 0
        ? data.locations
        : previous?.locations;
      const diffs = Array.isArray(data.diffs) && data.diffs.length > 0
        ? data.diffs
        : previous?.diffs;
      const output = typeof data.output === 'string' && data.output.length > 0
        ? data.output
        : previous?.output;
      const status = nonEmptyString(data.status) ?? previous?.status ?? 'in_progress';
      const settled = data.phase === 'result' || status === 'completed' || status === 'failed';
      return {
        callId,
        title,
        kind,
        rawInput,
        locations,
        diffs,
        output,
        status,
        settled: settled || previous?.settled === true,
        isError: data.isError === true || status === 'failed',
        firstSeq: previous?.firstSeq ?? event.seq,
        firstTime: previous?.firstTime ?? event.time,
        lastSeq: event.seq,
        lastTime: event.time,
      };
    }

    /**
     * Compute the `anchorSeq` that places a tool row cleanly inside the turn's
     * collapsible Process section:
     * - While the turn is live (`answerSeq === null`), use the real `firstSeq`.
     * - Once settled, `turn-process` sits at `controlSeq - 0.1` and the final
     *   answer sits at `answerSeq`. Mapping `firstSeq` monotonically into
     *   `(controlSeq - 0.095, answerSeq - 0.001)` puts every tool row strictly
     *   below the `Worked for Xs` disclosure button and strictly above the
     *   assistant's response, preserving exact chronological order.
     */
    function computeAnchorSeq(rawSeq, location) {
      if (location?.kind !== 'turn' && location?.kind !== 'step') return rawSeq;
      const turn = location.turn;
      if (turn?.status !== 'closed') return rawSeq;
      const tp = turn.data?.get?.('turn-process');
      const lastStep = Array.isArray(turn.steps) ? turn.steps[turn.steps.length - 1] : undefined;
      const answerSeq = tp?.answerAnchorSeq ?? lastStep?.data?.get?.('assistant-step')?.finalNode?.seq ?? null;
      const controlSeq = tp?.controlAnchorSeq ?? answerSeq;
      if (typeof controlSeq !== 'number' || typeof answerSeq !== 'number') return rawSeq;
      if (rawSeq >= controlSeq) return rawSeq;
      const lo = controlSeq - 0.095;
      const hi = answerSeq - 0.001;
      if (!(lo < hi)) return rawSeq;
      const baseSeq = typeof turn.start?.seq === 'number' ? turn.start.seq : 0;
      const offset = Math.max(0, rawSeq - baseSeq);
      return lo + (hi - lo) * (offset / (offset + 64));
    }

    const externalToolDefinition = {
      kind: 'external-agents-tool',
      target: 'chat',
      match: {
        [TOOL_RECORD_TYPE](event) {
          const data = event?.data;
          const callId = nonEmptyString(data?.callId);
          if (callId === undefined) return null;
          // Always return `role: 'start'` so the earliest event for `callId`
          // anchors the context even when a fast tool arrives already settled
          // in a single event; subsequent events for the same `callId` update it.
          return { id: callId, role: 'start' };
        },
      },
      start(_context, match) {
        return reduceToolEvent(undefined, match);
      },
      update(context, match) {
        return reduceToolEvent(context.state, match);
      },
      publication() {
        return 'immediate';
      },
      buildViewNode(context) {
        let state = context.state;
        if (state === undefined) {
          for (const match of context.matches ?? []) state = reduceToolEvent(state, match);
        }
        if (state === undefined) return null;

        const location = context.start?.location ?? context.matches?.[0]?.location ?? { kind: 'unresolved' };
        const turnObj = location.kind === 'turn' || location.kind === 'step' ? location.turn : undefined;
        const turnNum = turnObj?.turn ?? 0;
        const stepNum = location.kind === 'step' ? location.step.step : 0;
        const turnClosed = turnObj?.status === 'closed';
        const endReason = turnObj?.end?.data?.reason?.kind;
        const interrupted = turnClosed && !state.settled && (endReason === 'aborted' || endReason === 'interrupted');
        const settled = state.settled || turnClosed;

        const { name, args, argsRaw, meta } = normalizeExternalTool(state);
        const argsView = SimplePartialArguments.fromObject(args);

        const root = settled
          ? {
            kind: 'tool-result',
            seq: state.lastSeq,
            time: state.lastTime,
            callId: state.callId,
            name,
            args: argsView,
            call: { name, argsRaw },
            callTime: state.firstTime,
            content: typeof state.output === 'string' && state.output.length > 0
              ? [{ type: 'text', text: state.output }]
              : [],
            isError: state.isError === true,
            ...(interrupted ? { error: { name: 'Error', code: 'interrupted' } } : {}),
            ...(meta ? { meta } : {}),
            subCalls: [],
          }
          : {
            phase: 'start',
            callId: state.callId,
            name,
            argsRaw,
            args: argsView,
            turn: turnNum,
            step: stepNum,
            time: state.firstTime,
            subCalls: [],
          };

        const anchorSeq = computeAnchorSeq(state.firstSeq, location);
        return {
          key: context.key,
          kind: 'tool-call',
          id: context.id,
          target: 'chat',
          anchorSeq,
          location,
          visibility: 'visible',
          data: { root },
        };
      },
    };

    const inject = ['uiConversation'];

    function apply(ctx) {
      ctx.effect(
        () => ctx.uiConversation.events.register(externalToolDefinition),
        'external-agents: tool nodes',
      );
    }

    return {
      name: 'external-agents-ui',
      inject,
      apply,
      // Exposed for unit testing the client bundle directly under Node.
      _internals: {
        TOOL_RECORD_TYPE,
        SimplePartialArguments,
        normalizeExternalTool,
        reduceToolEvent,
        computeAnchorSeq,
        externalToolDefinition,
      },
    };
  },
});
