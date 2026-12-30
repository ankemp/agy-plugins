/**
 * Hybrid live-preview Markdown notes editor for AGY Todo auxiliary pane.
 * Exposed as window.AGYNotesEditor in classic script tags and CommonJS module.exports in Node.
 */
((root, factory) => {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(root);
  } else {
    const api = factory(root);
    root.AGYNotesEditor = api;
    if (root?.window && root.window !== root) {
      root.window.AGYNotesEditor = api;
    }
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, (root) => {
  let cachedCommonJsCm = null;

  const INLINE_CONTAINER_TYPES = {
    StrongEmphasis: true,
    Emphasis: true,
    Strikethrough: true,
    Link: true,
    InlineCode: true,
    Autolink: true,
  };

  const INLINE_SPAN_CONFIG = {
    StrongEmphasis: { markName: 'EmphasisMark', className: 'cm-md-strong' },
    Emphasis: { markName: 'EmphasisMark', className: 'cm-md-em' },
    Strikethrough: { markName: 'StrikethroughMark', className: 'cm-md-strike' },
    InlineCode: { markName: 'CodeMark', className: 'cm-md-code' },
  };

  /**
   * Resolves the AGYCodeMirror bundle either from an explicit argument, global scope,
   * or CommonJS fallback when running headless tests in Node.
   * @param {object} [cm]
   * @returns {object | null}
   */
  function resolveCodeMirror(cm) {
    if (cm && typeof cm.syntaxTree === 'function') {
      return cm;
    }
    if (root?.AGYCodeMirror && typeof root.AGYCodeMirror.syntaxTree === 'function') {
      return root.AGYCodeMirror;
    }
    if (root?.window?.AGYCodeMirror && typeof root.window.AGYCodeMirror.syntaxTree === 'function') {
      return root.window.AGYCodeMirror;
    }
    if (
      typeof globalThis !== 'undefined' &&
      globalThis.AGYCodeMirror &&
      typeof globalThis.AGYCodeMirror.syntaxTree === 'function'
    ) {
      return globalThis.AGYCodeMirror;
    }
    if (cachedCommonJsCm) {
      return cachedCommonJsCm;
    }
    if (typeof require === 'function') {
      try {
        const required = require('./vendor/cm6-bundle.js');
        if (required && typeof required.syntaxTree === 'function') {
          cachedCommonJsCm = required;
          return cachedCommonJsCm;
        }
      } catch (_err) {
        // Ignore and try loading classic bundle in a VM below.
      }
      if (typeof __dirname === 'string') {
        try {
          const fs = require('node:fs');
          const path = require('node:path');
          const vm = require('node:vm');
          let bundlePath = path.join(__dirname, 'vendor', 'cm6-bundle.js');
          if (!fs.existsSync(bundlePath)) {
            bundlePath = path.join(
              __dirname,
              '..',
              '..',
              '..',
              '..',
              '..',
              'dist',
              'plugins',
              'agy-todo',
              'sidecars',
              'panel',
              'public',
              'vendor',
              'cm6-bundle.js',
            );
          }
          const code = fs.readFileSync(bundlePath, 'utf8');
          const sandbox = { window: {}, globalThis: null, self: null, console: console };
          sandbox.globalThis = sandbox;
          sandbox.self = sandbox;
          vm.runInNewContext(code, sandbox, { filename: bundlePath });
          const loaded = sandbox.AGYCodeMirror || sandbox.window.AGYCodeMirror;
          if (loaded && typeof loaded.syntaxTree === 'function') {
            cachedCommonJsCm = loaded;
            return cachedCommonJsCm;
          }
        } catch (_err2) {
          return null;
        }
      }
    }
    return null;
  }

  function getUrlConstructor() {
    if (typeof URL === 'function') {
      return URL;
    }
    if (root && typeof root.URL === 'function') {
      return root.URL;
    }
    if (typeof require === 'function') {
      try {
        const urlMod = require('node:url');
        if (urlMod && typeof urlMod.URL === 'function') {
          return urlMod.URL;
        }
      } catch (_err) {
        return null;
      }
    }
    return null;
  }

  /**
   * Validates that a raw URL string uses strictly the http: or https: scheme.
   * Rejects javascript:, data:, file:, bare hostnames, and malformed URLs.
   * @param {unknown} rawUrl
   * @returns {boolean}
   */
  function isSafeHttpUrl(rawUrl) {
    if (typeof rawUrl !== 'string') {
      return false;
    }
    const trimmed = rawUrl.trim();
    if (!trimmed || !/^https?:\/\//i.test(trimmed)) {
      return false;
    }
    const UrlCtor = getUrlConstructor();
    if (UrlCtor) {
      try {
        const parsed = new UrlCtor(trimmed);
        return (
          (parsed.protocol === 'http:' || parsed.protocol === 'https:') && Boolean(parsed.host)
        );
      } catch (_err) {
        return false;
      }
    }
    // biome-ignore lint/suspicious/noControlCharactersInRegex: intentionally rejects ASCII control characters in URLs
    if (/[\u0000-\u001f\u007f\s]/.test(trimmed)) {
      return false;
    }
    const match = trimmed.match(/^https?:\/\/([^/?#]+)(?:[/?#].*)?$/i);
    if (!match) {
      return false;
    }
    const authority = match[1];
    const atIdx = authority.lastIndexOf('@');
    const hostPort = atIdx >= 0 ? authority.slice(atIdx + 1) : authority;
    const host = hostPort.replace(/:\d+$/, '');
    return Boolean(host);
  }

  /**
   * Returns true if any range in the editor selection overlaps [from, to] inclusively.
   * @param {{ ranges?: Array<{ from: number, to: number }>, from?: number, to?: number }} selection
   * @param {number} from
   * @param {number} to
   * @returns {boolean}
   */
  function isSelectionInRange(selection, from, to) {
    if (!selection || typeof from !== 'number' || typeof to !== 'number' || from > to) {
      return false;
    }
    const ranges = Array.isArray(selection.ranges)
      ? selection.ranges
      : typeof selection.from === 'number' && typeof selection.to === 'number'
        ? [selection]
        : null;
    if (!ranges) {
      return false;
    }
    for (let i = 0; i < ranges.length; i += 1) {
      const range = ranges[i];
      if (range && range.from <= to && range.to >= from) {
        return true;
      }
    }
    return false;
  }

  /**
   * Returns true if the editor selection touches any position on the given line.
   * @param {{ selection?: object }} state
   * @param {{ from: number, to: number }} line
   * @returns {boolean}
   */
  function isSelectionOnLine(state, line) {
    if (!state?.selection || !line) {
      return false;
    }
    return isSelectionInRange(state.selection, line.from, line.to);
  }

  function isHorizontalWhitespace(ch) {
    return ch === ' ' || ch === '\t';
  }

  function buildSafeLinkAttrs(url) {
    return {
      'data-md-href': url,
      title: `Cmd/Ctrl+Click to open ${url}`,
    };
  }

  function emitSyntaxOrHide(specs, from, to, revealed) {
    if (from >= to) {
      return;
    }
    if (revealed) {
      specs.push({ kind: 'mark', from: from, to: to, className: 'cm-md-syntax' });
    } else {
      specs.push({ kind: 'hide', from: from, to: to });
    }
  }

  function addHeadingSpecs(state, node, level, hasFocus, specs, addLineSpec) {
    const line = state.doc.lineAt(node.from);
    addLineSpec(line.from, `cm-md-h${level}`);
    const onLine = hasFocus && isSelectionOnLine(state, line);

    let child = node.firstChild;
    while (child) {
      if (child.name === 'HeaderMark') {
        if (child.from === node.from) {
          let openTo = child.to;
          if (openTo < line.to && isHorizontalWhitespace(state.sliceDoc(openTo, openTo + 1))) {
            openTo += 1;
          }
          emitSyntaxOrHide(specs, child.from, openTo, onLine);
        } else {
          let closeFrom = child.from;
          if (
            closeFrom > node.from &&
            isHorizontalWhitespace(state.sliceDoc(closeFrom - 1, closeFrom))
          ) {
            closeFrom -= 1;
          }
          emitSyntaxOrHide(specs, closeFrom, child.to, onLine);
        }
      }
      child = child.nextSibling;
    }
  }

  function addBlockquoteSpecs(state, node, addLineSpec, minLineNum, maxLineNum) {
    let startNum = state.doc.lineAt(node.from).number;
    let endNum = state.doc.lineAt(node.to).number;
    if (typeof minLineNum === 'number' && startNum < minLineNum) {
      startNum = minLineNum;
    }
    if (typeof maxLineNum === 'number' && endNum > maxLineNum) {
      endNum = maxLineNum;
    }
    for (let ln = startNum; ln <= endNum; ln += 1) {
      addLineSpec(state.doc.line(ln).from, 'cm-md-quote');
    }
  }

  function addQuoteMarkSpecs(state, node, hasFocus, specs, quoteLinePrefixEnd) {
    const line = state.doc.lineAt(node.from);
    let to = node.to;
    if (to < line.to && state.sliceDoc(to, to + 1) === ' ') {
      to += 1;
    }
    const prevEnd = quoteLinePrefixEnd.get(line.from) || line.from;
    if (to > prevEnd) {
      quoteLinePrefixEnd.set(line.from, to);
    }
    emitSyntaxOrHide(specs, node.from, to, hasFocus && isSelectionOnLine(state, line));
  }

  function addHorizontalRuleSpecs(state, node, hasFocus, specs, quoteLinePrefixEnd) {
    const line = state.doc.lineAt(node.from);
    const quoteEnd = quoteLinePrefixEnd.get(line.from);
    const from = quoteEnd && quoteEnd > line.from ? Math.max(quoteEnd, node.from) : line.from;
    const to = line.to;
    if (from >= to) {
      return;
    }
    if (hasFocus && isSelectionOnLine(state, line)) {
      specs.push({ kind: 'mark', from: from, to: to, className: 'cm-md-syntax' });
    } else {
      specs.push({ kind: 'widget', from: from, to: to, widget: 'hr' });
    }
  }

  function addInlineSpanSpecs(node, config, revealed, specs) {
    const marks = [];
    let child = node.firstChild;
    while (child) {
      if (child.name === config.markName) {
        marks.push({ from: child.from, to: child.to });
      }
      child = child.nextSibling;
    }
    if (marks.length < 2) {
      return;
    }
    const openMark = marks[0];
    const closeMark = marks[marks.length - 1];
    emitSyntaxOrHide(specs, openMark.from, openMark.to, revealed);
    if (openMark.to < closeMark.from) {
      specs.push({
        kind: 'mark',
        from: openMark.to,
        to: closeMark.from,
        className: config.className,
      });
    }
    emitSyntaxOrHide(specs, closeMark.from, closeMark.to, revealed);
  }

  function addLinkSpecs(state, node, revealed, specs) {
    let openBracket = null;
    let closeBracket = null;
    let openParen = null;
    let closeParen = null;
    let urlNode = null;
    let titleNode = null;

    let child = node.firstChild;
    while (child) {
      if (child.name === 'LinkMark') {
        const markText = state.sliceDoc(child.from, child.to);
        if (markText === '[' && !openBracket) {
          openBracket = child;
        } else if (markText === ']' && openBracket && !closeBracket) {
          closeBracket = child;
        } else if (markText === '(' && closeBracket && !openParen) {
          openParen = child;
        } else if (markText === ')' && openParen) {
          closeParen = child;
        }
      } else if (child.name === 'URL' && !urlNode) {
        urlNode = child;
      } else if (child.name === 'LinkTitle' && !titleNode) {
        titleNode = child;
      }
      child = child.nextSibling;
    }

    // Ignore shortcut/reference bracket constructs such as [plain text] or [Docs][ref].
    if (!openBracket || !closeBracket || !openParen || !closeParen) {
      return;
    }

    let rawUrl = urlNode ? state.sliceDoc(urlNode.from, urlNode.to) : '';
    if (
      rawUrl.length >= 2 &&
      rawUrl.charAt(0) === '<' &&
      rawUrl.charAt(rawUrl.length - 1) === '>'
    ) {
      rawUrl = rawUrl.slice(1, -1);
    }
    const safe = isSafeHttpUrl(rawUrl);

    if (openBracket.to < closeBracket.from) {
      const textSpec = {
        kind: 'mark',
        from: openBracket.to,
        to: closeBracket.from,
        className: 'cm-md-link',
      };
      if (safe) {
        textSpec.attrs = buildSafeLinkAttrs(rawUrl);
      }
      specs.push(textSpec);
    }

    if (!revealed) {
      specs.push({ kind: 'hide', from: openBracket.from, to: openBracket.to });
      specs.push({ kind: 'hide', from: closeBracket.from, to: closeParen.to });
      return;
    }

    specs.push({
      kind: 'mark',
      from: openBracket.from,
      to: openBracket.to,
      className: 'cm-md-syntax',
    });
    specs.push({
      kind: 'mark',
      from: closeBracket.from,
      to: openParen.to,
      className: 'cm-md-syntax',
    });
    if (urlNode && urlNode.from < urlNode.to) {
      specs.push({ kind: 'mark', from: urlNode.from, to: urlNode.to, className: 'cm-md-link-url' });
    }
    if (titleNode && titleNode.from < titleNode.to) {
      specs.push({
        kind: 'mark',
        from: titleNode.from,
        to: titleNode.to,
        className: 'cm-md-syntax',
      });
    }
    specs.push({
      kind: 'mark',
      from: closeParen.from,
      to: closeParen.to,
      className: 'cm-md-syntax',
    });
  }

  function addAutolinkSpecs(state, node, revealed, specs) {
    let openMark = null;
    let closeMark = null;
    let urlNode = null;

    let child = node.firstChild;
    while (child) {
      if (child.name === 'LinkMark') {
        const markText = state.sliceDoc(child.from, child.to);
        if (markText === '<') {
          openMark = child;
        } else if (markText === '>') {
          closeMark = child;
        }
      } else if (child.name === 'URL') {
        urlNode = child;
      }
      child = child.nextSibling;
    }

    if (urlNode && urlNode.from < urlNode.to) {
      const rawUrl = state.sliceDoc(urlNode.from, urlNode.to);
      const urlSpec = {
        kind: 'mark',
        from: urlNode.from,
        to: urlNode.to,
        className: 'cm-md-link',
      };
      if (isSafeHttpUrl(rawUrl)) {
        urlSpec.attrs = buildSafeLinkAttrs(rawUrl);
      }
      specs.push(urlSpec);
    }

    if (openMark) {
      emitSyntaxOrHide(specs, openMark.from, openMark.to, revealed);
    }
    if (closeMark) {
      emitSyntaxOrHide(specs, closeMark.from, closeMark.to, revealed);
    }
  }

  function addListItemSpecs(state, node, hasFocus, specs) {
    let listMark = null;
    let taskNode = null;
    let child = node.firstChild;
    while (child) {
      if (child.name === 'ListMark' && !listMark) {
        listMark = child;
      } else if (child.name === 'Task' && !taskNode) {
        taskNode = child;
      }
      child = child.nextSibling;
    }

    if (!listMark) {
      return;
    }

    if (taskNode) {
      let taskMarker = null;
      let taskChild = taskNode.firstChild;
      while (taskChild) {
        if (taskChild.name === 'TaskMarker') {
          taskMarker = taskChild;
          break;
        }
        taskChild = taskChild.nextSibling;
      }
      if (taskMarker) {
        const markerFrom = listMark.from;
        const markerTo = taskMarker.to;
        const markerText = state.sliceDoc(taskMarker.from, taskMarker.to);
        const checked = markerText === '[x]' || markerText === '[X]';

        if (hasFocus && isSelectionInRange(state.selection, markerFrom, markerTo)) {
          specs.push({ kind: 'mark', from: markerFrom, to: markerTo, className: 'cm-md-syntax' });
        } else {
          specs.push({
            kind: 'widget',
            from: markerFrom,
            to: markerTo,
            widget: 'checkbox',
            checked: checked,
            markerFrom: markerFrom,
            markerTo: markerTo,
          });
        }

        if (checked) {
          let bodyFrom = taskMarker.to;
          while (
            bodyFrom < taskNode.to &&
            isHorizontalWhitespace(state.sliceDoc(bodyFrom, bodyFrom + 1))
          ) {
            bodyFrom += 1;
          }
          if (bodyFrom < taskNode.to) {
            specs.push({
              kind: 'mark',
              from: bodyFrom,
              to: taskNode.to,
              className: 'cm-md-task-done',
            });
          }
        }
        return;
      }
    }

    const markText = state.sliceDoc(listMark.from, listMark.to);
    if (markText === '-' || markText === '*' || markText === '+') {
      if (hasFocus && isSelectionInRange(state.selection, listMark.from, listMark.to)) {
        specs.push({
          kind: 'mark',
          from: listMark.from,
          to: listMark.to,
          className: 'cm-md-syntax',
        });
      } else {
        specs.push({ kind: 'widget', from: listMark.from, to: listMark.to, widget: 'bullet' });
      }
    } else {
      specs.push({
        kind: 'mark',
        from: listMark.from,
        to: listMark.to,
        className: 'cm-md-list-num',
      });
    }
  }

  function normalizeVisibleRanges(visibleRanges, doc) {
    if (!doc || doc.length === 0) {
      return [];
    }
    if (!Array.isArray(visibleRanges)) {
      return [{ from: 0, to: doc.length, minLineNum: 1, maxLineNum: doc.lines }];
    }
    if (visibleRanges.length === 0) {
      return [];
    }
    const raw = [];
    for (let i = 0; i < visibleRanges.length; i += 1) {
      const r = visibleRanges[i];
      if (!r || typeof r.from !== 'number' || typeof r.to !== 'number') {
        continue;
      }
      const from = Math.max(0, Math.min(r.from, doc.length));
      const to = Math.max(0, Math.min(r.to, doc.length));
      if (from > to) {
        continue;
      }
      const startLine = doc.lineAt(from);
      const endLine = doc.lineAt(to);
      raw.push({
        from: startLine.from,
        to: endLine.to,
        minLineNum: startLine.number,
        maxLineNum: endLine.number,
      });
    }
    if (raw.length === 0) {
      return [];
    }
    if (raw.length > 1) {
      raw.sort((a, b) => a.from - b.from || a.to - b.to);
    }
    const merged = [raw[0]];
    for (let j = 1; j < raw.length; j += 1) {
      const prev = merged[merged.length - 1];
      const curr = raw[j];
      if (curr.minLineNum <= prev.maxLineNum + 1) {
        if (curr.to > prev.to) {
          prev.to = curr.to;
          prev.maxLineNum = curr.maxLineNum;
        }
      } else {
        merged.push(curr);
      }
    }
    return merged;
  }

  function addIndentGuideSpecs(
    state,
    listItems,
    quoteLinePrefixEnd,
    fencedRanges,
    specs,
    minLineNum,
    maxLineNum,
  ) {
    if (listItems.length === 0) {
      return;
    }

    const lineIntervals = [];
    for (let i = 0; i < listItems.length; i += 1) {
      const item = listItems[i];
      if (item.depth < 2) {
        continue;
      }
      let startLn = state.doc.lineAt(item.from).number;
      if (startLn < minLineNum) {
        startLn = minLineNum;
      }
      let endLn = state.doc.lineAt(item.to).number;
      if (endLn > maxLineNum) {
        endLn = maxLineNum;
      }
      if (startLn > endLn) {
        continue;
      }
      const prevInterval =
        lineIntervals.length > 0 ? lineIntervals[lineIntervals.length - 1] : null;
      if (prevInterval && startLn <= prevInterval.end + 1) {
        if (endLn > prevInterval.end) {
          prevInterval.end = endLn;
        }
      } else {
        lineIntervals.push({ start: startLn, end: endLn });
      }
    }

    if (lineIntervals.length === 0) {
      return;
    }

    const activeStack = [];
    let itemIdx = 0;
    let fencedIdx = 0;

    for (let iv = 0; iv < lineIntervals.length; iv += 1) {
      const interval = lineIntervals[iv];
      for (let ln = interval.start; ln <= interval.end; ln += 1) {
        const line = state.doc.line(ln);
        const scanStart = quoteLinePrefixEnd.get(line.from) || line.from;
        const lineText = line.text;
        const relStart = scanStart - line.from;
        let relPos = relStart;
        while (relPos < lineText.length && isHorizontalWhitespace(lineText.charAt(relPos))) {
          relPos += 1;
        }
        const firstNonWs = line.from + relPos;
        if (firstNonWs >= line.to) {
          continue;
        }

        while (fencedIdx < fencedRanges.length && fencedRanges[fencedIdx].to < firstNonWs) {
          fencedIdx += 1;
        }
        if (fencedIdx < fencedRanges.length && fencedRanges[fencedIdx].from <= firstNonWs) {
          continue;
        }

        while (activeStack.length > 0 && activeStack[activeStack.length - 1].to < firstNonWs) {
          activeStack.pop();
        }
        while (itemIdx < listItems.length && listItems[itemIdx].from <= firstNonWs) {
          const candidate = listItems[itemIdx];
          itemIdx += 1;
          if (candidate.to >= firstNonWs) {
            activeStack.push(candidate);
          }
        }

        const depthAtContent =
          activeStack.length > 0 ? activeStack[activeStack.length - 1].depth : 0;
        const nestingDepth = depthAtContent - 1;
        if (nestingDepth <= 0) {
          continue;
        }

        let guidesEmitted = 0;
        let relGuidePos = relStart;
        while (relGuidePos < relPos && guidesEmitted < nestingDepth) {
          const ch = lineText.charAt(relGuidePos);
          if (ch === '\t') {
            guidesEmitted += 1;
            specs.push({
              kind: 'widget',
              from: line.from + relGuidePos,
              to: line.from + relGuidePos,
              widget: 'indent-guide',
              depth: guidesEmitted,
            });
            relGuidePos += 1;
          } else if (
            relGuidePos + 1 < relPos &&
            ch === ' ' &&
            lineText.charAt(relGuidePos + 1) === ' '
          ) {
            guidesEmitted += 1;
            specs.push({
              kind: 'widget',
              from: line.from + relGuidePos,
              to: line.from + relGuidePos,
              widget: 'indent-guide',
              depth: guidesEmitted,
            });
            relGuidePos += 2;
          } else {
            break;
          }
        }
      }
    }
  }

  /**
   * Maps spec kind to a sort bucket matching CodeMirror 6 RangeSetBuilder startSide ordering:
   * line (-2e8) < point widget (-1e8) < replace/hide (499999999) < mark (500000000).
   */
  function specKindOrder(spec) {
    if (spec.kind === 'line') {
      return 0;
    }
    if (spec.kind === 'widget' && spec.from === spec.to) {
      return 1;
    }
    if (spec.kind === 'hide' || spec.kind === 'widget') {
      return 2;
    }
    return 3;
  }

  function compareSpecs(a, b) {
    const startA = a.kind === 'line' ? a.pos : a.from;
    const startB = b.kind === 'line' ? b.pos : b.from;
    if (startA !== startB) {
      return startA - startB;
    }
    const orderA = specKindOrder(a);
    const orderB = specKindOrder(b);
    if (orderA !== orderB) {
      return orderA - orderB;
    }
    const endA = a.kind === 'line' ? a.pos : a.to;
    const endB = b.kind === 'line' ? b.pos : b.to;
    if (endA !== endB) {
      return endA - endB;
    }
    const depthDiff = (a.depth || 0) - (b.depth || 0);
    if (depthDiff !== 0) {
      return depthDiff;
    }
    const labelA = a.className || a.widget || '';
    const labelB = b.className || b.widget || '';
    if (labelA < labelB) return -1;
    if (labelA > labelB) return 1;
    return 0;
  }

  function computeLivePreviewSpecsRaw(state, resolvedCm, options) {
    if (!state?.doc || state.doc.length === 0) {
      return [];
    }
    if (!resolvedCm || typeof resolvedCm.syntaxTree !== 'function') {
      return [];
    }

    const tree = resolvedCm.syntaxTree(state);
    if (!tree) {
      return [];
    }

    const ranges = normalizeVisibleRanges(options?.visibleRanges, state.doc);
    if (ranges.length === 0) {
      return [];
    }

    const hasFocus = options?.hasFocus !== false;
    const specs = [];
    const seenLineClasses = new Set();
    const seenNodes = ranges.length > 1 ? new Set() : null;

    function addLineSpec(pos, className) {
      const key = `${pos}:${className}`;
      if (seenLineClasses.has(key)) {
        return;
      }
      seenLineClasses.add(key);
      specs.push({ kind: 'line', pos: pos, className: className });
    }

    for (let rIdx = 0; rIdx < ranges.length; rIdx += 1) {
      const range = ranges[rIdx];
      const rangeFrom = range.from;
      const rangeTo = range.to;
      const minLineNum = range.minLineNum;
      const maxLineNum = range.maxLineNum;
      const inlineRevealStack = [];
      let listItemDepth = 0;
      const listItems = [];
      const fencedRanges = [];
      const quoteLinePrefixEnd = new Map();

      tree.iterate({
        from: rangeFrom,
        to: rangeTo,
        enter: (nodeRef) => {
          const name = nodeRef.name;

          if (name === 'FencedCode') {
            fencedRanges.push({ from: nodeRef.from, to: nodeRef.to });
            return false;
          }

          if (INLINE_CONTAINER_TYPES[name]) {
            const parentRevealed =
              inlineRevealStack.length > 0 && inlineRevealStack[inlineRevealStack.length - 1];
            const revealed =
              hasFocus &&
              (parentRevealed || isSelectionInRange(state.selection, nodeRef.from, nodeRef.to));
            inlineRevealStack.push(revealed);

            if (seenNodes) {
              const inlineKey = `${name}:${nodeRef.from}:${nodeRef.to}`;
              if (seenNodes.has(inlineKey)) {
                return;
              }
              seenNodes.add(inlineKey);
            }

            if (INLINE_SPAN_CONFIG[name]) {
              addInlineSpanSpecs(nodeRef.node, INLINE_SPAN_CONFIG[name], revealed, specs);
            } else if (name === 'Link') {
              addLinkSpecs(state, nodeRef.node, revealed, specs);
            } else if (name === 'Autolink') {
              addAutolinkSpecs(state, nodeRef.node, revealed, specs);
            }
            return;
          }

          if (name === 'ListItem') {
            listItemDepth += 1;
            listItems.push({ from: nodeRef.from, to: nodeRef.to, depth: listItemDepth });
            if (nodeRef.from >= rangeFrom && nodeRef.from <= rangeTo) {
              addListItemSpecs(state, nodeRef.node, hasFocus, specs);
            }
            return;
          }

          if (name.startsWith('ATXHeading') && name.length === 11) {
            const level = name.charAt(10);
            if (level >= '1' && level <= '6') {
              addHeadingSpecs(state, nodeRef.node, level, hasFocus, specs, addLineSpec);
            }
            return;
          }

          if (name === 'Blockquote') {
            addBlockquoteSpecs(state, nodeRef.node, addLineSpec, minLineNum, maxLineNum);
            return;
          }

          if (name === 'QuoteMark') {
            addQuoteMarkSpecs(state, nodeRef.node, hasFocus, specs, quoteLinePrefixEnd);
            return;
          }

          if (name === 'HorizontalRule') {
            addHorizontalRuleSpecs(state, nodeRef.node, hasFocus, specs, quoteLinePrefixEnd);
            return;
          }

          if (name === 'URL') {
            const parent = nodeRef.node.parent;
            if (!parent || (parent.name !== 'Link' && parent.name !== 'Autolink')) {
              const rawUrl = state.sliceDoc(nodeRef.from, nodeRef.to);
              if (isSafeHttpUrl(rawUrl)) {
                specs.push({
                  kind: 'mark',
                  from: nodeRef.from,
                  to: nodeRef.to,
                  className: 'cm-md-link',
                  attrs: buildSafeLinkAttrs(rawUrl),
                });
              }
            }
          }
        },
        leave: (nodeRef) => {
          if (INLINE_CONTAINER_TYPES[nodeRef.name]) {
            inlineRevealStack.pop();
          } else if (nodeRef.name === 'ListItem') {
            listItemDepth -= 1;
          }
        },
      });

      addIndentGuideSpecs(
        state,
        listItems,
        quoteLinePrefixEnd,
        fencedRanges,
        specs,
        minLineNum,
        maxLineNum,
      );
    }

    return specs;
  }

  /**
   * Computes sorted, deterministic Live Preview decoration specs for a CodeMirror Markdown state.
   * When `options.hasFocus === false`, active-line and active-span syntax markers remain hidden.
   * When `options.visibleRanges` is provided, traversal and specs are scoped to those ranges.
   * @param {object} state
   * @param {object} [cm]
   * @param {{ hasFocus?: boolean, visibleRanges?: Array<{ from: number, to: number }> }} [options]
   * @returns {Array<object>}
   */
  function computeLivePreviewSpecs(state, cm, options) {
    const resolvedCm = resolveCodeMirror(cm);
    const specs = computeLivePreviewSpecsRaw(state, resolvedCm, options);
    specs.sort(compareSpecs);
    return specs;
  }

  const DELIMITER_PAIRS = {
    '*': '*',
    _: '_',
    '`': '`',
    '~': '~',
    '[': ']',
  };

  const CLAIMED_MOD_KEYS = {
    b: true,
    i: true,
    k: true,
    '`': true,
  };

  function isHorizontalRuleLine(text) {
    return /^[ \t]*([-*_])(?:[ \t]*\1){2,}[ \t]*$/.test(text);
  }

  function isInFencedCode(state, pos) {
    const resolvedCm = resolveCodeMirror();
    if (!resolvedCm || typeof resolvedCm.syntaxTree !== 'function') {
      return false;
    }
    const tree = resolvedCm.syntaxTree(state);
    if (!tree || typeof tree.resolveInner !== 'function') {
      return false;
    }
    let node = tree.resolveInner(pos, -1);
    while (node) {
      if (node.name === 'FencedCode') {
        return true;
      }
      node = node.parent;
    }
    return false;
  }

  function isEditorEditable(state, cm) {
    if (!state || state.readOnly) {
      return false;
    }
    const resolvedCm = resolveCodeMirror(cm);
    if (resolvedCm?.EditorView?.editable && typeof state.facet === 'function') {
      return state.facet(resolvedCm.EditorView.editable) !== false;
    }
    return true;
  }

  function makeOrientedSelection(range, from, to) {
    if (range && range.anchor > range.head) {
      return { anchor: to, head: from };
    }
    return { anchor: from, head: to };
  }

  function matchListOrTaskPrefix(text) {
    if (isHorizontalRuleLine(text)) {
      return null;
    }
    const taskMatch = text.match(/^([ \t]*)([-*+])[ \t]+\[[ xX]\](?:[ \t]+|$)/);
    if (taskMatch) {
      return {
        kind: 'task',
        prefixLen: taskMatch[0].length,
        nextPrefix: `${taskMatch[1]}${taskMatch[2]} [ ] `,
      };
    }
    const bulletMatch = text.match(/^([ \t]*)([-*+])[ \t]+/);
    if (bulletMatch) {
      return {
        kind: 'bullet',
        prefixLen: bulletMatch[0].length,
        nextPrefix: `${bulletMatch[1]}${bulletMatch[2]} `,
      };
    }
    const orderedMatch = text.match(/^([ \t]*)(\d+)([.)])[ \t]+/);
    if (orderedMatch) {
      const nextNum = parseInt(orderedMatch[2], 10) + 1;
      return {
        kind: 'ordered',
        prefixLen: orderedMatch[0].length,
        nextPrefix: `${orderedMatch[1]}${nextNum}${orderedMatch[3]} `,
      };
    }
    return null;
  }

  function buildInsertContinuationSpec(range, insertion) {
    return {
      changes: { from: range.from, to: range.to, insert: insertion },
      selection: { anchor: range.from + insertion.length },
      scrollIntoView: true,
      userEvent: 'input',
    };
  }

  function buildClearRangeSpec(from, to) {
    return {
      changes: { from: from, to: to, insert: '' },
      selection: { anchor: from },
      scrollIntoView: true,
      userEvent: 'delete',
    };
  }

  /**
   * Computes smart list / task / blockquote continuation or empty-prefix exit on Enter.
   * Returns null for plain lines, fenced code, multi-line selections, or cursor before prefix.
   * @param {object} state
   * @returns {object | null}
   */
  function computeSmartEnter(state) {
    if (!state?.doc || !state.selection || state.selection.ranges.length !== 1) {
      return null;
    }
    const range = state.selection.main;
    const line = state.doc.lineAt(range.from);
    if (range.to > line.to || isInFencedCode(state, range.from)) {
      return null;
    }

    const offset = range.from - line.from;
    const text = line.text;

    const quoteMatch = text.match(/^([ \t]*(?:>[ \t]?)+)/);
    if (quoteMatch) {
      const quotePrefix = quoteMatch[1];
      if (offset < quotePrefix.length) {
        return null;
      }
      const innerText = text.slice(quotePrefix.length);
      const innerList = matchListOrTaskPrefix(innerText);
      if (innerList) {
        const listOffset = offset - quotePrefix.length;
        if (listOffset < innerList.prefixLen) {
          return null;
        }
        if (innerText.slice(innerList.prefixLen).trim() === '') {
          return buildClearRangeSpec(line.from + quotePrefix.length, line.to);
        }
        return buildInsertContinuationSpec(range, `\n${quotePrefix}${innerList.nextPrefix}`);
      }
      if (innerText.trim() === '') {
        return buildClearRangeSpec(line.from, line.to);
      }
      const lastCh = quotePrefix.charAt(quotePrefix.length - 1);
      const normalizedQuote = isHorizontalWhitespace(lastCh) ? quotePrefix : `${quotePrefix} `;
      return buildInsertContinuationSpec(range, `\n${normalizedQuote}`);
    }

    const listInfo = matchListOrTaskPrefix(text);
    if (!listInfo || offset < listInfo.prefixLen) {
      return null;
    }
    if (text.slice(listInfo.prefixLen).trim() === '') {
      return buildClearRangeSpec(line.from, line.to);
    }
    return buildInsertContinuationSpec(range, `\n${listInfo.nextPrefix}`);
  }

  /**
   * Indents or outdents list lines (bullet, ordered, task) by 2 spaces (or leading tab).
   * Returns null outside list lines so Tab / Shift-Tab lets focus escape the editor naturally.
   * @param {object} state
   * @param {boolean} [outdent]
   * @returns {object | null}
   */
  function computeSmartTab(state, outdent) {
    if (!state?.doc || !state.selection) {
      return null;
    }
    const range = state.selection.main;
    const startLineNum = state.doc.lineAt(range.from).number;
    let endLineNum = state.doc.lineAt(range.to).number;
    if (!range.empty && endLineNum > startLineNum && range.to === state.doc.line(endLineNum).from) {
      endLineNum -= 1;
    }

    const listLines = [];
    for (let ln = startLineNum; ln <= endLineNum; ln += 1) {
      const line = state.doc.line(ln);
      if (isInFencedCode(state, line.from)) {
        return null;
      }
      if (matchListOrTaskPrefix(line.text)) {
        listLines.push(line);
      } else if (startLineNum === endLineNum || line.text.trim() !== '') {
        return null;
      }
    }

    if (listLines.length === 0) {
      return null;
    }

    const changes = [];
    for (let i = 0; i < listLines.length; i += 1) {
      const targetLine = listLines[i];
      if (!outdent) {
        changes.push({ from: targetLine.from, to: targetLine.from, insert: '  ' });
      } else if (targetLine.text.charAt(0) === '\t') {
        changes.push({ from: targetLine.from, to: targetLine.from + 1, insert: '' });
      } else if (targetLine.text.slice(0, 2) === '  ') {
        changes.push({ from: targetLine.from, to: targetLine.from + 2, insert: '' });
      } else if (targetLine.text.charAt(0) === ' ') {
        changes.push({ from: targetLine.from, to: targetLine.from + 1, insert: '' });
      }
    }

    if (changes.length === 0) {
      return null;
    }

    const changeSet = state.changes(changes);
    return {
      changes: changes,
      selection: state.selection.map(changeSet, outdent ? -1 : 1),
      scrollIntoView: true,
      userEvent: outdent ? 'delete' : 'input',
    };
  }

  function countContiguousChars(docSliceFn, startPos, step, ch, limit) {
    let count = 0;
    let pos = startPos;
    while (pos >= 0 && pos < limit) {
      const nextPos = step > 0 ? pos : pos - 1;
      if (nextPos < 0 || nextPos + 1 > limit || docSliceFn(nextPos, nextPos + 1) !== ch) {
        break;
      }
      count += 1;
      pos += step;
    }
    return count;
  }

  function hasBalancedSingleStarOutside(state, from, to) {
    const docLen = state.doc.length;
    const slice = (a, b) => state.sliceDoc(a, b);
    const beforeCount = countContiguousChars(slice, from, -1, '*', docLen);
    const afterCount = countContiguousChars(slice, to, 1, '*', docLen);
    // Avoid misclassifying **bold** delimiters (2 stars) as *italic* wrappers.
    return beforeCount % 2 === 1 && afterCount % 2 === 1;
  }

  /**
   * Toggles inline Markdown delimiter wrapping (**, *, `, etc.) around the selection
   * or inserts a centered empty delimiter pair at a collapsed cursor.
   * @param {object} state
   * @param {string} marker
   * @returns {object}
   */
  function computeToggleInlineWrap(state, marker) {
    if (!state?.doc || !state.selection || typeof marker !== 'string' || !marker) {
      return { changes: [] };
    }
    const range = state.selection.main;
    const mLen = marker.length;

    if (range.empty) {
      return {
        changes: { from: range.from, to: range.to, insert: marker + marker },
        selection: { anchor: range.from + mLen },
        scrollIntoView: true,
        userEvent: 'input',
      };
    }

    const from = range.from;
    const to = range.to;
    const docLen = state.doc.length;

    const hasOutside =
      from >= mLen &&
      to + mLen <= docLen &&
      state.sliceDoc(from - mLen, from) === marker &&
      state.sliceDoc(to, to + mLen) === marker &&
      (marker !== '*' || hasBalancedSingleStarOutside(state, from, to));

    if (hasOutside) {
      return {
        changes: [
          { from: from - mLen, to: from, insert: '' },
          { from: to, to: to + mLen, insert: '' },
        ],
        selection: makeOrientedSelection(range, from - mLen, to - mLen),
        scrollIntoView: true,
        userEvent: 'delete',
      };
    }

    const selected = state.sliceDoc(from, to);
    if (
      selected.length >= mLen * 2 &&
      selected.slice(0, mLen) === marker &&
      selected.slice(selected.length - mLen) === marker
    ) {
      let canUnwrapInside = false;
      if (marker === '*') {
        let lead = 0;
        let trail = 0;
        while (lead < selected.length && selected.charAt(lead) === '*') lead += 1;
        while (trail < selected.length && selected.charAt(selected.length - 1 - trail) === '*')
          trail += 1;
        canUnwrapInside =
          lead % 2 === 1 &&
          trail % 2 === 1 &&
          lead + trail <= selected.length &&
          !selected.slice(lead, selected.length - trail).includes('*');
      } else {
        canUnwrapInside = !selected.slice(mLen, selected.length - mLen).includes(marker);
      }

      if (canUnwrapInside) {
        return {
          changes: [
            { from: from, to: from + mLen, insert: '' },
            { from: to - mLen, to: to, insert: '' },
          ],
          selection: makeOrientedSelection(range, from, to - mLen * 2),
          scrollIntoView: true,
          userEvent: 'delete',
        };
      }
    }

    return {
      changes: [
        { from: from, to: from, insert: marker },
        { from: to, to: to, insert: marker },
      ],
      selection: makeOrientedSelection(range, from + mLen, to + mLen),
      scrollIntoView: true,
      userEvent: 'input',
    };
  }

  /**
   * Inserts a Markdown link template based on selection:
   * - safe http(s) URL -> `[](url)` with cursor inside `[]`
   * - non-URL text -> `[text](url)` with `url` selected
   * - empty selection -> `[](url)` with cursor inside `[]`
   * @param {object} state
   * @returns {object}
   */
  function computeInsertLink(state) {
    if (!state?.doc || !state.selection) {
      return { changes: [] };
    }
    const range = state.selection.main;
    const from = range.from;
    const to = range.to;

    if (range.empty) {
      return {
        changes: { from: from, to: to, insert: '[](url)' },
        selection: { anchor: from + 1 },
        scrollIntoView: true,
        userEvent: 'input',
      };
    }

    const selected = state.sliceDoc(from, to);
    if (isSafeHttpUrl(selected)) {
      const cleanUrl = selected.trim();
      return {
        changes: { from: from, to: to, insert: `[](${cleanUrl})` },
        selection: { anchor: from + 1 },
        scrollIntoView: true,
        userEvent: 'input',
      };
    }

    const inserted = `[${selected}](url)`;
    const urlStart = from + 1 + selected.length + 2;
    return {
      changes: { from: from, to: to, insert: inserted },
      selection: { anchor: urlStart, head: urlStart + 3 },
      scrollIntoView: true,
      userEvent: 'input',
    };
  }

  /**
   * Wraps a non-empty selection when typing *, _, `, ~, or [ (closing with ]).
   * Returns null on empty selection, invalid range, or non-delimiter text.
   * @param {object} state
   * @param {number} from
   * @param {number} to
   * @param {string} text
   * @returns {object | null}
   */
  function computeDelimiterWrap(state, from, to, text) {
    if (
      !state?.doc ||
      typeof from !== 'number' ||
      typeof to !== 'number' ||
      from < 0 ||
      to > state.doc.length ||
      from >= to ||
      typeof text !== 'string' ||
      !Object.hasOwn(DELIMITER_PAIRS, text)
    ) {
      return null;
    }

    const close = DELIMITER_PAIRS[text];
    const main = state.selection ? state.selection.main : null;
    const sel =
      main && main.from === from && main.to === to
        ? makeOrientedSelection(main, from + 1, to + 1)
        : { anchor: from + 1, head: to + 1 };

    return {
      changes: [
        { from: from, to: from, insert: text },
        { from: to, to: to, insert: close },
      ],
      selection: sel,
      scrollIntoView: true,
      userEvent: 'input',
    };
  }

  /**
   * Toggles a Markdown task checkbox marker (`[ ]` <-> `[x]`, `[X]` -> `[ ]`).
   * Accepts either the 3-char bracket range `[ ]` or full list+task prefix `- [ ]`.
   * @param {object} state
   * @param {number} markerFrom
   * @param {number} markerTo
   * @returns {object | null}
   */
  function computeToggleTask(state, markerFrom, markerTo) {
    if (
      !isEditorEditable(state) ||
      !state.doc ||
      typeof markerFrom !== 'number' ||
      typeof markerTo !== 'number' ||
      markerFrom < 0 ||
      markerTo > state.doc.length ||
      markerFrom >= markerTo
    ) {
      return null;
    }

    const slice = state.sliceDoc(markerFrom, markerTo);
    let bracketFrom = -1;
    let bracketText = '';

    if (/^\[[ xX]\]$/.test(slice)) {
      bracketFrom = markerFrom;
      bracketText = slice;
    } else {
      const prefixMatch = slice.match(/^[-*+][ \t]+(\[[ xX]\])$/);
      if (prefixMatch) {
        bracketText = prefixMatch[1];
        bracketFrom = markerTo - 3;
      }
    }

    if (bracketFrom < 0) {
      return null;
    }

    const nextChar = bracketText === '[ ]' ? 'x' : ' ';
    return {
      changes: { from: bracketFrom + 1, to: bracketFrom + 2, insert: nextChar },
      userEvent: 'input',
    };
  }

  function isClaimedModShortcut(event) {
    if (!event || event.altKey || event.shiftKey) {
      return false;
    }
    let platform = null;
    if (typeof navigator !== 'undefined' && navigator) {
      if (
        navigator.userAgentData &&
        typeof navigator.userAgentData.platform === 'string' &&
        navigator.userAgentData.platform.length > 0
      ) {
        platform = navigator.userAgentData.platform;
      } else if (typeof navigator.platform === 'string') {
        platform = navigator.platform;
      }
    }
    let hasMod;
    if (platform !== null) {
      const isMac = /Mac|iPod|iPhone|iPad/i.test(platform);
      hasMod = isMac
        ? Boolean(event.metaKey) && !event.ctrlKey
        : Boolean(event.ctrlKey) && !event.metaKey;
    } else {
      hasMod = Boolean(event.metaKey) !== Boolean(event.ctrlKey);
    }
    if (!hasMod) {
      return false;
    }
    const key = typeof event.key === 'string' ? event.key.toLowerCase() : '';
    return Object.hasOwn(CLAIMED_MOD_KEYS, key) || event.code === 'Backquote';
  }

  function makeCommandHandler(resolvedCm, computeFn) {
    return (view) => {
      if (!view || !isEditorEditable(view.state, resolvedCm)) {
        return false;
      }
      const spec = computeFn(view.state);
      if (!spec) {
        return false;
      }
      view.dispatch(spec);
      return true;
    };
  }

  /**
   * Builds the high-precedence Obsidian keymap extension and pre-bubble keydown guard
   * preventing /preload.js from forwarding claimed modifier chords to the AGY Hub.
   * @param {object} [cm]
   * @returns {Array<object>}
   */
  function createNotesKeymap(cm) {
    const resolvedCm = resolveCodeMirror(cm);
    if (!resolvedCm?.keymap || !resolvedCm.Prec || !resolvedCm.EditorView) {
      return [];
    }

    const bindings = [
      { key: 'Enter', run: makeCommandHandler(resolvedCm, computeSmartEnter) },
      {
        key: 'Tab',
        run: makeCommandHandler(resolvedCm, (s) => computeSmartTab(s, false)),
      },
      {
        key: 'Shift-Tab',
        run: makeCommandHandler(resolvedCm, (s) => computeSmartTab(s, true)),
      },
      {
        key: 'Mod-b',
        run: makeCommandHandler(resolvedCm, (s) => computeToggleInlineWrap(s, '**')),
      },
      {
        key: 'Mod-i',
        run: makeCommandHandler(resolvedCm, (s) => computeToggleInlineWrap(s, '*')),
      },
      {
        key: 'Mod-`',
        run: makeCommandHandler(resolvedCm, (s) => computeToggleInlineWrap(s, '`')),
      },
      { key: 'Mod-k', run: makeCommandHandler(resolvedCm, computeInsertLink) },
    ];

    // @codemirror/lang-markdown registers its own Enter binding at Prec.high; Prec.highest
    // ensures our smart list/task Enter and Tab passthrough run first regardless of extension order.
    const extensions = [resolvedCm.Prec.highest(resolvedCm.keymap.of(bindings))];
    if (typeof resolvedCm.EditorView.domEventHandlers === 'function') {
      extensions.push(
        resolvedCm.EditorView.domEventHandlers({
          keydown: (event, view) => {
            if (view && isEditorEditable(view.state, resolvedCm) && isClaimedModShortcut(event)) {
              if (typeof event.preventDefault === 'function') {
                event.preventDefault();
              }
            }
            return false;
          },
        }),
      );
    }
    return extensions;
  }

  const NOTES_MODE_STORAGE_KEY = 'agy-todo.notes-mode';
  const EXTERNAL_SYNC_USER_EVENT = 'externalSync';
  const widgetClassCache = new WeakMap();

  function normalizeNotesMode(mode) {
    return mode === 'source' ? 'source' : 'live';
  }

  function resolveStorage(storage) {
    if (storage !== undefined) {
      return storage;
    }
    try {
      if (typeof localStorage !== 'undefined' && localStorage) {
        return localStorage;
      }
    } catch (_err) {
      return null;
    }
    try {
      if (root?.localStorage) {
        return root.localStorage;
      }
    } catch (_err2) {
      return null;
    }
    return null;
  }

  /**
   * Loads the saved notes view mode ('live' or 'source') from storage,
   * defaulting to 'live' when unset, invalid, or storage throws.
   * @param {Storage | null} [storage]
   * @returns {'live' | 'source'}
   */
  function loadSavedNotesMode(storage) {
    try {
      const target = resolveStorage(storage);
      if (!target || typeof target.getItem !== 'function') {
        return 'live';
      }
      const raw = target.getItem(NOTES_MODE_STORAGE_KEY);
      return raw === 'source' ? 'source' : 'live';
    } catch (_err) {
      return 'live';
    }
  }

  /**
   * Persists the notes view mode ('live' or 'source') safely to storage.
   * @param {'live' | 'source'} mode
   * @param {Storage | null} [storage]
   */
  function saveNotesMode(mode, storage) {
    const normalized = normalizeNotesMode(mode);
    try {
      const target = resolveStorage(storage);
      if (target && typeof target.setItem === 'function') {
        target.setItem(NOTES_MODE_STORAGE_KEY, normalized);
      }
    } catch (_err) {
      // Ignore storage quota or sandbox access errors.
    }
  }

  function getWidgetConstructors(resolvedCm) {
    if (!resolvedCm?.WidgetType) {
      return null;
    }
    const BaseWidget = resolvedCm.WidgetType;
    if (widgetClassCache.has(BaseWidget)) {
      return widgetClassCache.get(BaseWidget);
    }

    class CheckboxWidget extends BaseWidget {
      constructor(checked, markerFrom, markerTo, disabled) {
        super();
        this.checked = Boolean(checked);
        this.markerFrom = markerFrom;
        this.markerTo = markerTo;
        this.disabled = Boolean(disabled);
      }

      eq(other) {
        return Boolean(
          other &&
            this.checked === other.checked &&
            this.markerFrom === other.markerFrom &&
            this.markerTo === other.markerTo &&
            this.disabled === other.disabled,
        );
      }

      ignoreEvent() {
        return true;
      }

      updateDOM(dom, view) {
        const locked = Boolean(this.disabled) || !isEditorEditable(view?.state, resolvedCm);
        dom.checked = Boolean(this.checked);
        dom.disabled = locked;
        dom._agyCheckboxState = {
          checked: Boolean(this.checked),
          markerFrom: this.markerFrom,
          markerTo: this.markerTo,
        };
        return true;
      }

      toDOM(view) {
        const input = document.createElement('input');
        input.type = 'checkbox';
        input.setAttribute('type', 'checkbox');
        input.className = 'cm-md-checkbox';
        input.setAttribute('aria-label', 'Toggle task');
        this.updateDOM(input, view);

        input.addEventListener('mousedown', (event) => {
          if (event && typeof event.preventDefault === 'function') {
            event.preventDefault();
          }
        });

        input.addEventListener('change', () => {
          const meta = input._agyCheckboxState;
          if (!view?.state || !isEditorEditable(view.state, resolvedCm)) {
            input.checked = Boolean(meta?.checked);
            return;
          }
          const spec = computeToggleTask(view.state, meta.markerFrom, meta.markerTo);
          if (!spec) {
            input.checked = Boolean(meta?.checked);
            return;
          }
          view.dispatch(spec);
        });

        return input;
      }
    }

    class BulletWidget extends BaseWidget {
      eq(other) {
        return Boolean(other && other instanceof BulletWidget);
      }

      ignoreEvent() {
        return true;
      }

      toDOM() {
        const span = document.createElement('span');
        span.className = 'cm-md-bullet';
        span.setAttribute('aria-hidden', 'true');
        span.textContent = '\u2022';
        return span;
      }
    }

    class HorizontalRuleWidget extends BaseWidget {
      eq(other) {
        return Boolean(other && other instanceof HorizontalRuleWidget);
      }

      ignoreEvent() {
        return true;
      }

      toDOM() {
        const span = document.createElement('span');
        span.className = 'cm-md-hr';
        span.setAttribute('role', 'separator');
        span.setAttribute('aria-hidden', 'true');
        return span;
      }
    }

    class IndentGuideWidget extends BaseWidget {
      constructor(depth) {
        super();
        this.depth = typeof depth === 'number' ? depth : 1;
      }

      eq(other) {
        return Boolean(other && this.depth === other.depth);
      }

      ignoreEvent() {
        return true;
      }

      toDOM() {
        const span = document.createElement('span');
        span.className = 'cm-md-indent-guide';
        span.setAttribute('aria-hidden', 'true');
        return span;
      }
    }

    const ctors = {
      CheckboxWidget: CheckboxWidget,
      BulletWidget: BulletWidget,
      HorizontalRuleWidget: HorizontalRuleWidget,
      IndentGuideWidget: IndentGuideWidget,
    };
    widgetClassCache.set(BaseWidget, ctors);
    return ctors;
  }

  function splitCrossLineHideSpecs(spec, doc, out) {
    const from = Math.max(0, Math.min(spec.from, doc.length));
    const to = Math.max(0, Math.min(spec.to, doc.length));
    if (from >= to) {
      return;
    }
    const startLine = doc.lineAt(from);
    const endLine = doc.lineAt(to);
    if (startLine.number === endLine.number) {
      out.push({ kind: 'hide', from: from, to: to });
      return;
    }
    for (let ln = startLine.number; ln <= endLine.number; ln += 1) {
      const line = doc.line(ln);
      const segFrom = Math.max(from, line.from);
      const segTo = Math.min(to, line.to);
      if (segFrom < segTo) {
        out.push({ kind: 'hide', from: segFrom, to: segTo });
      }
    }
  }

  function normalizeSpecsForDecorationSet(specs, doc) {
    if (!Array.isArray(specs) || specs.length === 0) {
      return [];
    }
    const out = [];
    for (let i = 0; i < specs.length; i += 1) {
      const spec = specs[i];
      if (!spec || typeof spec !== 'object') {
        continue;
      }
      if (spec.kind === 'line') {
        if (typeof spec.pos === 'number' && spec.pos >= 0 && (!doc || spec.pos <= doc.length)) {
          out.push(spec);
        }
        continue;
      }
      if (typeof spec.from !== 'number' || typeof spec.to !== 'number') {
        continue;
      }
      const from = doc ? Math.max(0, Math.min(spec.from, doc.length)) : Math.max(0, spec.from);
      const to = doc ? Math.max(0, Math.min(spec.to, doc.length)) : Math.max(0, spec.to);
      if (spec.kind === 'hide') {
        if (from >= to) {
          continue;
        }
        if (doc) {
          splitCrossLineHideSpecs({ kind: 'hide', from: from, to: to }, doc, out);
        } else {
          out.push({ kind: 'hide', from: from, to: to });
        }
      } else if (spec.kind === 'mark') {
        if (from < to) {
          out.push(spec);
        }
      } else if (spec.kind === 'widget') {
        if (from > to) {
          continue;
        }
        if (doc && from < to && doc.lineAt(from).number !== doc.lineAt(to).number) {
          continue;
        }
        out.push(spec);
      }
    }
    out.sort(compareSpecs);

    const resolved = [];
    let lastReplaceEnd = -1;
    let needsResort = false;
    for (let j = 0; j < out.length; j += 1) {
      let item = out[j];
      if (item.kind === 'hide') {
        if (item.from < lastReplaceEnd) {
          if (lastReplaceEnd >= item.to) {
            continue;
          }
          item = { kind: 'hide', from: lastReplaceEnd, to: item.to };
          needsResort = true;
        }
        lastReplaceEnd = item.to;
      } else if (item.kind === 'widget') {
        if (item.from < lastReplaceEnd) {
          continue;
        }
        if (item.from < item.to) {
          lastReplaceEnd = item.to;
        }
      }
      resolved.push(item);
    }

    if (needsResort) {
      resolved.sort(compareSpecs);
    }
    return resolved;
  }

  function createWidgetForSpec(widgets, spec, disabled) {
    if (spec.widget === 'checkbox') {
      return new widgets.CheckboxWidget(spec.checked, spec.markerFrom, spec.markerTo, disabled);
    }
    if (spec.widget === 'bullet') {
      return new widgets.BulletWidget();
    }
    if (spec.widget === 'hr') {
      return new widgets.HorizontalRuleWidget();
    }
    return new widgets.IndentGuideWidget(spec.depth);
  }

  /**
   * Builds a CodeMirror 6 DecorationSet from Live Preview specs using RangeSetBuilder,
   * enforcing sort order, cross-line ViewPlugin safety, and non-overlapping replace bounds.
   * @param {Array<object>} specs
   * @param {object} [cm]
   * @param {{ doc?: object, disabled?: boolean }} [options]
   * @returns {object | null}
   */
  function buildDecorationsFromSpecs(specs, cm, options) {
    const resolvedCm = resolveCodeMirror(cm);
    if (!resolvedCm?.RangeSetBuilder || !resolvedCm.Decoration || !resolvedCm.WidgetType) {
      return null;
    }
    const opts = options || {};
    const widgets = getWidgetConstructors(resolvedCm);
    const normalized = normalizeSpecsForDecorationSet(specs, opts.doc || null);
    const builder = new resolvedCm.RangeSetBuilder();

    for (let i = 0; i < normalized.length; i += 1) {
      const spec = normalized[i];
      if (spec.kind === 'line') {
        builder.add(spec.pos, spec.pos, resolvedCm.Decoration.line({ class: spec.className }));
      } else if (spec.kind === 'hide') {
        builder.add(spec.from, spec.to, resolvedCm.Decoration.replace({}));
      } else if (spec.kind === 'mark') {
        const markConfig = { class: spec.className };
        if (spec.attrs) {
          markConfig.attributes = spec.attrs;
        }
        builder.add(spec.from, spec.to, resolvedCm.Decoration.mark(markConfig));
      } else if (spec.kind === 'widget') {
        const widgetInstance = createWidgetForSpec(widgets, spec, Boolean(opts.disabled));
        if (spec.from === spec.to) {
          builder.add(
            spec.from,
            spec.to,
            resolvedCm.Decoration.widget({ widget: widgetInstance, side: -1 }),
          );
        } else {
          builder.add(
            spec.from,
            spec.to,
            resolvedCm.Decoration.replace({ widget: widgetInstance }),
          );
        }
      }
    }

    return builder.finish();
  }

  /**
   * Computes Live Preview specs for a CodeMirror state and builds a DecorationSet.
   * @param {object} state
   * @param {object} [cm]
   * @param {{ hasFocus?: boolean, visibleRanges?: Array<{ from: number, to: number }> }} [options]
   * @returns {object | null}
   */
  function buildDecorationSet(state, cm, options) {
    const resolvedCm = resolveCodeMirror(cm);
    if (!state || !resolvedCm) {
      return null;
    }
    const opts = options || {};
    const specs = computeLivePreviewSpecsRaw(state, resolvedCm, {
      hasFocus: opts.hasFocus !== false,
      visibleRanges: opts.visibleRanges,
    });
    return buildDecorationsFromSpecs(specs, resolvedCm, {
      doc: state.doc,
      disabled: !isEditorEditable(state, resolvedCm),
    });
  }

  function createLivePreviewPlugin(resolvedCm) {
    if (!resolvedCm?.ViewPlugin) {
      return [];
    }
    return resolvedCm.ViewPlugin.fromClass(
      class {
        constructor(view) {
          this.hasFocus = Boolean(view?.hasFocus);
          this.decorations =
            buildDecorationSet(view.state, resolvedCm, {
              hasFocus: this.hasFocus,
              visibleRanges: view?.visibleRanges,
            }) || resolvedCm.Decoration.none;
        }

        update(update) {
          const nextFocus = Boolean(update?.view?.hasFocus);
          const editableChanged =
            Boolean(update.startState) &&
            isEditorEditable(update.startState, resolvedCm) !==
              isEditorEditable(update.state, resolvedCm);
          if (
            update.docChanged ||
            update.selectionSet ||
            update.viewportChanged ||
            update.focusChanged ||
            nextFocus !== this.hasFocus ||
            editableChanged
          ) {
            this.hasFocus = nextFocus;
            this.decorations =
              buildDecorationSet(update.state, resolvedCm, {
                hasFocus: nextFocus,
                visibleRanges: update.view?.visibleRanges,
              }) || resolvedCm.Decoration.none;
          }
        }
      },
      {
        decorations: (value) => value.decorations,
      },
    );
  }

  function createSourceHighlightExtension(resolvedCm) {
    if (!resolvedCm?.HighlightStyle || !resolvedCm.syntaxHighlighting || !resolvedCm.tags) {
      return [];
    }
    const t = resolvedCm.tags;
    const style = resolvedCm.HighlightStyle.define([
      {
        tag: [t.heading, t.heading1, t.heading2, t.heading3, t.heading4, t.heading5, t.heading6],
        color: 'var(--ui-fg)',
        fontWeight: '700',
      },
      { tag: t.strong, color: 'var(--ui-fg)', fontWeight: '700' },
      { tag: t.emphasis, color: 'var(--ui-fg)', fontStyle: 'italic' },
      { tag: t.strikethrough, color: 'var(--ui-fg-muted)', textDecoration: 'line-through' },
      { tag: t.monospace, color: 'var(--ui-code-fg)' },
      { tag: [t.link, t.url], color: 'var(--ui-primary)' },
      { tag: t.quote, color: 'var(--ui-fg-muted)' },
      {
        // Lezer tags entire BulletList/OrderedList/Task blocks with t.list; keep list content
        // readable and dim only markers (processingInstruction) and task brackets [ ]/[x] (atom).
        tag: [t.meta, t.processingInstruction, t.punctuation, t.contentSeparator, t.atom],
        color: 'var(--ui-fg-faint)',
      },
    ]);
    return resolvedCm.syntaxHighlighting(style);
  }

  /**
   * Returns the CodeMirror mode extension for either 'live' (Live Preview plugin)
   * or 'source' (subtle syntax-highlighted raw Markdown).
   * @param {'live' | 'source'} mode
   * @param {object} [cm]
   * @returns {object | Array<object>}
   */
  function buildModeExtension(mode, cm) {
    const resolvedCm = resolveCodeMirror(cm);
    if (!resolvedCm) {
      return [];
    }
    return normalizeNotesMode(mode) === 'source'
      ? createSourceHighlightExtension(resolvedCm)
      : createLivePreviewPlugin(resolvedCm);
  }

  function buildEditableExtension(disabled, resolvedCm) {
    const exts = [];
    if (resolvedCm.EditorState?.readOnly) {
      exts.push(resolvedCm.EditorState.readOnly.of(Boolean(disabled)));
    }
    if (resolvedCm.EditorView?.editable) {
      exts.push(resolvedCm.EditorView.editable.of(!disabled));
    }
    return exts;
  }

  function findLinkHrefElement(target) {
    let cur = target;
    if (cur && cur.nodeType === 3) {
      cur = cur.parentElement || cur.parentNode;
    }
    if (!cur) {
      return null;
    }
    if (typeof cur.closest === 'function') {
      return cur.closest('[data-md-href]');
    }
    while (cur) {
      if (typeof cur.getAttribute === 'function' && cur.getAttribute('data-md-href') !== null) {
        return cur;
      }
      cur = cur.parentElement || cur.parentNode;
    }
    return null;
  }

  function openExternalUrlFallback(url) {
    if (typeof window !== 'undefined' && typeof window.open === 'function') {
      window.open(url, '_blank', 'noopener,noreferrer');
      return;
    }
    if (root && typeof root.open === 'function') {
      root.open(url, '_blank', 'noopener,noreferrer');
    }
  }

  /**
   * Handles clicks on `.cm-md-link` spans: plain clicks pass through for cursor
   * editing, while Mod+Click (Cmd/Ctrl) opens validated http(s) URLs externally.
   * @param {MouseEvent | object} event
   * @param {{ openUrl?: (url: string) => void }} [options]
   * @returns {boolean}
   */
  function handleLinkClick(event, options) {
    if (!event || !(event.metaKey || event.ctrlKey)) {
      return false;
    }
    if (event.button !== undefined && event.button !== 0) {
      return false;
    }
    const linkEl = findLinkHrefElement(event.target);
    if (!linkEl || typeof linkEl.getAttribute !== 'function') {
      return false;
    }
    const rawHref = linkEl.getAttribute('data-md-href');
    if (!isSafeHttpUrl(rawHref)) {
      return false;
    }
    if (typeof event.preventDefault === 'function') {
      event.preventDefault();
    }
    const cleanHref = rawHref.trim();
    const openUrl =
      options && typeof options.openUrl === 'function' ? options.openUrl : openExternalUrlFallback;
    openUrl(cleanHref);
    return true;
  }

  function buildDelimiterWrapFilter(resolvedCm) {
    if (!resolvedCm.EditorState?.transactionFilter) {
      return [];
    }
    return resolvedCm.EditorState.transactionFilter.of((tr) => {
      if (
        !tr ||
        typeof tr.isUserEvent !== 'function' ||
        !tr.isUserEvent('input.type') ||
        !tr.docChanged
      ) {
        return tr;
      }
      if (!tr.startState || !isEditorEditable(tr.startState, resolvedCm)) {
        return tr;
      }
      const selection = tr.startState.selection;
      if (selection?.ranges?.length !== 1 || selection.main.empty) {
        return tr;
      }
      const sel = selection.main;
      let changeCount = 0;
      let changeFrom = -1;
      let changeTo = -1;
      let insertedText = '';
      tr.changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
        changeCount += 1;
        changeFrom = fromA;
        changeTo = toA;
        insertedText = inserted.toString();
      });
      if (changeCount !== 1 || changeFrom !== sel.from || changeTo !== sel.to) {
        return tr;
      }
      const wrapSpec = computeDelimiterWrap(tr.startState, sel.from, sel.to, insertedText);
      return wrapSpec || tr;
    });
  }

  function buildExternalSyncUpdateListener(resolvedCm, onChange, options) {
    if (!resolvedCm.EditorView?.updateListener) {
      return [];
    }
    const deferValue = Boolean(
      options?.deferChangeValue || (typeof onChange === 'function' && onChange.length === 0),
    );
    return resolvedCm.EditorView.updateListener.of((viewUpdate) => {
      if (!viewUpdate?.docChanged || typeof onChange !== 'function') {
        return;
      }
      const txs = viewUpdate.transactions;
      const isExternal =
        Array.isArray(txs) &&
        txs.length > 0 &&
        txs.every(
          (tr) =>
            tr && typeof tr.isUserEvent === 'function' && tr.isUserEvent(EXTERNAL_SYNC_USER_EVENT),
        );
      if (isExternal) {
        return;
      }
      if (deferValue) {
        onChange(undefined, viewUpdate);
      } else {
        onChange(viewUpdate.state.doc.toString(), viewUpdate);
      }
    });
  }

  /**
   * Builds the full CodeMirror 6 extension array for the hybrid Markdown notes editor.
   * @param {object} [options]
   * @returns {Array<object>}
   */
  function buildEditorExtensions(options) {
    const opts = options || {};
    const resolvedCm = resolveCodeMirror(opts.cm);
    if (!resolvedCm) {
      return [];
    }

    const modeCompartment =
      opts.modeCompartment || (resolvedCm.Compartment ? new resolvedCm.Compartment() : null);
    const editableCompartment =
      opts.editableCompartment || (resolvedCm.Compartment ? new resolvedCm.Compartment() : null);
    const mode = normalizeNotesMode(opts.mode);
    const disabled = Boolean(opts.disabled);
    const extensions = [];

    if (typeof resolvedCm.markdown === 'function') {
      const mdExts = [];
      if (resolvedCm.Strikethrough) mdExts.push(resolvedCm.Strikethrough);
      if (resolvedCm.TaskList) mdExts.push(resolvedCm.TaskList);
      if (resolvedCm.Autolink) mdExts.push(resolvedCm.Autolink);
      extensions.push(resolvedCm.markdown({ extensions: mdExts }));
    }

    extensions.push(createNotesKeymap(resolvedCm));

    let baseKeymap = [];
    if (Array.isArray(resolvedCm.defaultKeymap)) {
      baseKeymap = baseKeymap.concat(resolvedCm.defaultKeymap);
    }
    if (Array.isArray(resolvedCm.historyKeymap)) {
      baseKeymap = baseKeymap.concat(resolvedCm.historyKeymap);
    }
    if (resolvedCm.keymap && baseKeymap.length > 0) {
      extensions.push(resolvedCm.keymap.of(baseKeymap));
    }

    if (typeof resolvedCm.history === 'function') {
      extensions.push(resolvedCm.history());
    }
    if (typeof resolvedCm.drawSelection === 'function') {
      extensions.push(resolvedCm.drawSelection());
    }
    if (resolvedCm.EditorView?.lineWrapping) {
      extensions.push(resolvedCm.EditorView.lineWrapping);
    }
    if (
      typeof opts.placeholderText === 'string' &&
      opts.placeholderText &&
      typeof resolvedCm.placeholder === 'function'
    ) {
      extensions.push(resolvedCm.placeholder(opts.placeholderText));
    }
    if (resolvedCm.EditorView?.contentAttributes) {
      extensions.push(
        resolvedCm.EditorView.contentAttributes.of({
          'aria-label': opts.ariaLabel || 'Project notes',
        }),
      );
    }

    const modeExt = buildModeExtension(mode, resolvedCm);
    extensions.push(modeCompartment ? modeCompartment.of(modeExt) : modeExt);

    const editableExt = buildEditableExtension(disabled, resolvedCm);
    extensions.push(editableCompartment ? editableCompartment.of(editableExt) : editableExt);

    extensions.push(buildDelimiterWrapFilter(resolvedCm));

    if (resolvedCm.EditorView && typeof resolvedCm.EditorView.domEventHandlers === 'function') {
      const domHandlers = {
        mousedown: (event) => handleLinkClick(event, { openUrl: opts.openUrl }),
      };
      if (typeof opts.onFocus === 'function') {
        domHandlers.focus = () => {
          opts.onFocus();
          return false;
        };
      }
      if (typeof opts.onBlur === 'function') {
        domHandlers.blur = (event, view) => {
          const related = event ? event.relatedTarget : null;
          if (
            related &&
            view?.dom &&
            typeof view.dom.contains === 'function' &&
            view.dom.contains(related)
          ) {
            return false;
          }
          opts.onBlur();
          return false;
        };
      }
      extensions.push(resolvedCm.EditorView.domEventHandlers(domHandlers));
    }

    extensions.push(
      buildExternalSyncUpdateListener(resolvedCm, opts.onChange, {
        deferChangeValue: Boolean(opts.deferChangeValue),
      }),
    );
    return extensions;
  }

  function toggleElementClass(el, className, force) {
    if (!el?.classList || typeof el.classList.toggle !== 'function') {
      return;
    }
    el.classList.toggle(className, Boolean(force));
  }

  function syncModeToggleUi(mode, mountEl, modeToggleEl) {
    const isSource = mode === 'source';
    toggleElementClass(mountEl, 'is-source', isSource);
    if (modeToggleEl) {
      if (typeof modeToggleEl.setAttribute === 'function') {
        modeToggleEl.setAttribute('aria-pressed', isSource ? 'true' : 'false');
      }
      modeToggleEl.textContent = 'Source';
      modeToggleEl.title = isSource ? 'Switch to Live Preview' : 'Toggle raw Markdown source';
    }
  }

  function isModKeyEvent(event, isKeyUp) {
    if (!event) {
      return false;
    }
    if (isKeyUp) {
      return Boolean(
        (event.metaKey && event.key !== 'Meta') || (event.ctrlKey && event.key !== 'Control'),
      );
    }
    return Boolean(
      event.metaKey || event.ctrlKey || event.key === 'Meta' || event.key === 'Control',
    );
  }

  function resolveWindowTarget(opts) {
    if (opts?.window) {
      return opts.window;
    }
    if (typeof window !== 'undefined' && window) {
      return window;
    }
    if (root && typeof root.addEventListener === 'function') {
      return root;
    }
    return null;
  }

  function createFallbackNotesController(opts, initialMode) {
    const mountEl = opts.mountEl || null;
    const fallbackEl = opts.fallbackEl || null;
    const modeToggleEl = opts.modeToggleEl || null;
    let currentMode = initialMode;
    let destroyed = false;

    if (mountEl) {
      mountEl.hidden = true;
    }
    if (fallbackEl) {
      fallbackEl.hidden = false;
      if (
        typeof opts.placeholderText === 'string' &&
        opts.placeholderText &&
        !fallbackEl.placeholder
      ) {
        fallbackEl.placeholder = opts.placeholderText;
      }
    }
    syncModeToggleUi(currentMode, mountEl, modeToggleEl);

    function onFallbackInput() {
      if (typeof opts.onChange === 'function') {
        opts.onChange(fallbackEl ? String(fallbackEl.value || '') : '');
      }
    }

    function onFallbackBlur() {
      if (typeof opts.onBlur === 'function') {
        opts.onBlur();
      }
    }

    function onToggleClick() {
      setMode(currentMode === 'source' ? 'live' : 'source');
    }

    if (fallbackEl && typeof fallbackEl.addEventListener === 'function') {
      fallbackEl.addEventListener('input', onFallbackInput);
      fallbackEl.addEventListener('blur', onFallbackBlur);
    }
    if (modeToggleEl && typeof modeToggleEl.addEventListener === 'function') {
      modeToggleEl.addEventListener('click', onToggleClick);
    }

    function setMode(nextMode) {
      const normalized = normalizeNotesMode(nextMode);
      const changed = normalized !== currentMode;
      currentMode = normalized;
      syncModeToggleUi(currentMode, mountEl, modeToggleEl);
      saveNotesMode(currentMode, opts.storage);
      if (changed && typeof opts.onModeChange === 'function') {
        opts.onModeChange(currentMode);
      }
    }

    return {
      getValue: () => (fallbackEl ? String(fallbackEl.value || '') : ''),
      setValue: (nextText) => {
        const text = typeof nextText === 'string' ? nextText : '';
        if (fallbackEl && fallbackEl.value !== text) {
          fallbackEl.value = text;
        }
      },
      setDisabled: (disabled) => {
        if (fallbackEl) {
          fallbackEl.disabled = Boolean(disabled);
        }
      },
      isFocused: () =>
        Boolean(
          fallbackEl && typeof document !== 'undefined' && document.activeElement === fallbackEl,
        ),
      getMode: () => currentMode,
      setMode: setMode,
      focus: () => {
        if (fallbackEl && typeof fallbackEl.focus === 'function') {
          fallbackEl.focus();
        }
      },
      destroy: () => {
        if (destroyed) {
          return;
        }
        destroyed = true;
        if (fallbackEl && typeof fallbackEl.removeEventListener === 'function') {
          fallbackEl.removeEventListener('input', onFallbackInput);
          fallbackEl.removeEventListener('blur', onFallbackBlur);
        }
        if (modeToggleEl && typeof modeToggleEl.removeEventListener === 'function') {
          modeToggleEl.removeEventListener('click', onToggleClick);
        }
      },
      isRichMode: () => false,
    };
  }

  /**
   * Mounts a CodeMirror 6 Live Preview / Source hybrid Markdown notes editor into `mountEl`
   * when CodeMirror 6 and browser Range APIs are available, or falls back cleanly to `fallbackEl`.
   * @param {object} options
   * @returns {object}
   */
  function createNotesEditor(options) {
    const opts = options || {};
    const mountEl = opts.mountEl || null;
    const fallbackEl = opts.fallbackEl || null;
    const modeToggleEl = opts.modeToggleEl || null;
    let currentMode = opts.initialMode
      ? normalizeNotesMode(opts.initialMode)
      : loadSavedNotesMode(opts.storage);
    const resolvedCm = opts.cm === null || opts.cm === false ? null : resolveCodeMirror(opts.cm);

    const canMountRich =
      Boolean(mountEl) &&
      typeof document !== 'undefined' &&
      typeof document.createRange === 'function' &&
      Boolean(
        resolvedCm &&
          typeof resolvedCm.EditorView === 'function' &&
          resolvedCm.EditorState &&
          typeof resolvedCm.EditorState.create === 'function',
      );

    if (!canMountRich) {
      return createFallbackNotesController(opts, currentMode);
    }

    const modeCompartment = new resolvedCm.Compartment();
    const editableCompartment = new resolvedCm.Compartment();
    let isDisabled = Boolean(opts.disabled);
    let destroyed = false;
    let blurFlushed = false;
    let focusSyncTimer = null;
    const placeholderText =
      typeof opts.placeholderText === 'string'
        ? opts.placeholderText
        : fallbackEl && typeof fallbackEl.placeholder === 'string'
          ? fallbackEl.placeholder
          : '';
    const ariaLabel =
      typeof opts.ariaLabel === 'string' && opts.ariaLabel
        ? opts.ariaLabel
        : (fallbackEl &&
            typeof fallbackEl.getAttribute === 'function' &&
            fallbackEl.getAttribute('aria-label')) ||
          'Project notes';
    const initialDoc =
      typeof opts.initialValue === 'string'
        ? opts.initialValue
        : fallbackEl && typeof fallbackEl.value === 'string'
          ? fallbackEl.value
          : '';

    function notifyBlurOnce() {
      if (blurFlushed || typeof opts.onBlur !== 'function') {
        return;
      }
      blurFlushed = true;
      opts.onBlur();
    }

    function markFocusActive() {
      blurFlushed = false;
    }

    const deferChangeValue = Boolean(
      opts.deferChangeValue || (typeof opts.onChange === 'function' && opts.onChange.length === 0),
    );

    function buildCurrentState(docText) {
      const extensions = buildEditorExtensions({
        cm: resolvedCm,
        mode: currentMode,
        disabled: isDisabled,
        placeholderText: placeholderText,
        ariaLabel: ariaLabel,
        modeCompartment: modeCompartment,
        editableCompartment: editableCompartment,
        deferChangeValue: deferChangeValue,
        onChange: (value, viewUpdate) => {
          markFocusActive();
          if (typeof opts.onChange === 'function') {
            opts.onChange(value, viewUpdate);
          }
        },
        onFocus: markFocusActive,
        onBlur: notifyBlurOnce,
        openUrl: opts.openUrl,
      });
      return resolvedCm.EditorState.create({
        doc: docText,
        extensions: extensions,
      });
    }

    const view = new resolvedCm.EditorView({
      state: buildCurrentState(initialDoc),
      parent: mountEl,
    });

    mountEl.hidden = false;
    if (fallbackEl) {
      fallbackEl.hidden = true;
    }
    toggleElementClass(mountEl, 'is-disabled', isDisabled);
    if (typeof mountEl.setAttribute === 'function') {
      mountEl.setAttribute('aria-disabled', isDisabled ? 'true' : 'false');
    }
    syncModeToggleUi(currentMode, mountEl, modeToggleEl);

    const win = resolveWindowTarget(opts);

    function clearFocusSyncTimer() {
      if (focusSyncTimer !== null) {
        clearTimeout(focusSyncTimer);
        focusSyncTimer = null;
      }
    }

    function flushFocusSync() {
      focusSyncTimer = null;
      if (destroyed || typeof view.update !== 'function') {
        return;
      }
      if (view.updateState === undefined || view.updateState === 0) {
        view.update([]);
      }
    }

    function scheduleFocusSync() {
      clearFocusSyncTimer();
      if (destroyed || typeof setTimeout !== 'function') {
        return;
      }
      focusSyncTimer = setTimeout(flushFocusSync, 15);
    }

    function onWindowKeyDown(event) {
      toggleElementClass(mountEl, 'cm-mod-held', isModKeyEvent(event, false));
    }

    function onWindowKeyUp(event) {
      toggleElementClass(mountEl, 'cm-mod-held', isModKeyEvent(event, true));
    }

    function onWindowFocus() {
      markFocusActive();
      scheduleFocusSync();
    }

    function onWindowBlur() {
      toggleElementClass(mountEl, 'cm-mod-held', false);
      const hadDomFocus = Boolean(
        typeof document !== 'undefined' &&
          view.dom &&
          typeof view.dom.contains === 'function' &&
          view.dom.contains(document.activeElement),
      );
      if (hadDomFocus) {
        notifyBlurOnce();
      }
      scheduleFocusSync();
    }

    function onToggleClick() {
      setMode(currentMode === 'source' ? 'live' : 'source');
    }

    if (win && typeof win.addEventListener === 'function') {
      win.addEventListener('keydown', onWindowKeyDown);
      win.addEventListener('keyup', onWindowKeyUp);
      win.addEventListener('focus', onWindowFocus);
      win.addEventListener('blur', onWindowBlur);
    }
    if (modeToggleEl && typeof modeToggleEl.addEventListener === 'function') {
      modeToggleEl.addEventListener('click', onToggleClick);
    }

    function setMode(nextMode) {
      if (destroyed) {
        return;
      }
      const normalized = normalizeNotesMode(nextMode);
      const changed = normalized !== currentMode;
      currentMode = normalized;
      view.dispatch({
        effects: modeCompartment.reconfigure(buildModeExtension(currentMode, resolvedCm)),
      });
      syncModeToggleUi(currentMode, mountEl, modeToggleEl);
      saveNotesMode(currentMode, opts.storage);
      if (changed && typeof opts.onModeChange === 'function') {
        opts.onModeChange(currentMode);
      }
    }

    return {
      getValue: () => view.state.doc.toString(),
      setValue: (nextText, setOpts) => {
        if (destroyed) {
          return;
        }
        const text = typeof nextText === 'string' ? nextText : '';
        const resetHistory = Boolean(setOpts?.resetHistory);
        if (resetHistory) {
          view.setState(buildCurrentState(text));
          return;
        }
        const current = view.state.doc.toString();
        if (current === text) {
          return;
        }
        view.dispatch({
          changes: { from: 0, to: current.length, insert: text },
          annotations: [
            resolvedCm.Transaction.userEvent.of(EXTERNAL_SYNC_USER_EVENT),
            resolvedCm.Transaction.addToHistory.of(false),
          ],
        });
      },
      setDisabled: (disabled) => {
        if (destroyed) {
          return;
        }
        const nextDisabled = Boolean(disabled);
        if (nextDisabled === isDisabled) {
          return;
        }
        isDisabled = nextDisabled;
        toggleElementClass(mountEl, 'is-disabled', isDisabled);
        if (typeof mountEl.setAttribute === 'function') {
          mountEl.setAttribute('aria-disabled', isDisabled ? 'true' : 'false');
        }
        view.dispatch({
          effects: editableCompartment.reconfigure(buildEditableExtension(isDisabled, resolvedCm)),
        });
      },
      isFocused: () => {
        if (destroyed) {
          return false;
        }
        if (
          typeof document !== 'undefined' &&
          typeof document.hasFocus === 'function' &&
          !document.hasFocus()
        ) {
          return false;
        }
        if (view.hasFocus) {
          return true;
        }
        return Boolean(
          typeof document !== 'undefined' &&
            view.dom &&
            typeof view.dom.contains === 'function' &&
            view.dom.contains(document.activeElement),
        );
      },
      getMode: () => currentMode,
      setMode: setMode,
      focus: () => {
        if (!destroyed && typeof view.focus === 'function') {
          markFocusActive();
          view.focus();
        }
      },
      destroy: () => {
        if (destroyed) {
          return;
        }
        destroyed = true;
        clearFocusSyncTimer();
        toggleElementClass(mountEl, 'cm-mod-held', false);
        if (win && typeof win.removeEventListener === 'function') {
          win.removeEventListener('keydown', onWindowKeyDown);
          win.removeEventListener('keyup', onWindowKeyUp);
          win.removeEventListener('focus', onWindowFocus);
          win.removeEventListener('blur', onWindowBlur);
        }
        if (modeToggleEl && typeof modeToggleEl.removeEventListener === 'function') {
          modeToggleEl.removeEventListener('click', onToggleClick);
        }
        if (typeof view.destroy === 'function') {
          view.destroy();
        }
      },
      isRichMode: () => true,
    };
  }

  return {
    NOTES_MODE_STORAGE_KEY: NOTES_MODE_STORAGE_KEY,
    isSafeHttpUrl: isSafeHttpUrl,
    isSelectionInRange: isSelectionInRange,
    isSelectionOnLine: isSelectionOnLine,
    computeLivePreviewSpecs: computeLivePreviewSpecs,
    computeSmartEnter: computeSmartEnter,
    computeSmartTab: computeSmartTab,
    computeToggleInlineWrap: computeToggleInlineWrap,
    computeInsertLink: computeInsertLink,
    computeDelimiterWrap: computeDelimiterWrap,
    computeToggleTask: computeToggleTask,
    createNotesKeymap: createNotesKeymap,
    loadSavedNotesMode: loadSavedNotesMode,
    saveNotesMode: saveNotesMode,
    buildDecorationsFromSpecs: buildDecorationsFromSpecs,
    buildDecorationSet: buildDecorationSet,
    buildModeExtension: buildModeExtension,
    buildEditorExtensions: buildEditorExtensions,
    handleLinkClick: handleLinkClick,
    createNotesEditor: createNotesEditor,
  };
});
