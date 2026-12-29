/**
 * Hybrid live-preview Markdown notes editor for AGY Todo auxiliary pane.
 * Exposed as window.AGYNotesEditor in classic script tags and CommonJS module.exports in Node.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(root);
  } else {
    var api = factory(root);
    root.AGYNotesEditor = api;
    if (root && root.window && root.window !== root) {
      root.window.AGYNotesEditor = api;
    }
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function (root) {
  'use strict';

  var cachedCommonJsCm = null;

  var INLINE_CONTAINER_TYPES = {
    StrongEmphasis: true,
    Emphasis: true,
    Strikethrough: true,
    Link: true,
    InlineCode: true,
    Autolink: true,
  };

  var INLINE_SPAN_CONFIG = {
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
    if (root && root.AGYCodeMirror && typeof root.AGYCodeMirror.syntaxTree === 'function') {
      return root.AGYCodeMirror;
    }
    if (
      root &&
      root.window &&
      root.window.AGYCodeMirror &&
      typeof root.window.AGYCodeMirror.syntaxTree === 'function'
    ) {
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
        var required = require('./vendor/cm6-bundle.js');
        if (required && typeof required.syntaxTree === 'function') {
          cachedCommonJsCm = required;
          return cachedCommonJsCm;
        }
      } catch (_err) {
        // Ignore and try loading classic bundle in a VM below.
      }
      if (typeof __dirname === 'string') {
        try {
          var fs = require('node:fs');
          var path = require('node:path');
          var vm = require('node:vm');
          var bundlePath = path.join(__dirname, 'vendor', 'cm6-bundle.js');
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
          var code = fs.readFileSync(bundlePath, 'utf8');
          var sandbox = { window: {}, globalThis: null, self: null, console: console };
          sandbox.globalThis = sandbox;
          sandbox.self = sandbox;
          vm.runInNewContext(code, sandbox, { filename: bundlePath });
          var loaded = sandbox.AGYCodeMirror || sandbox.window.AGYCodeMirror;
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
        var urlMod = require('node:url');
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
    var trimmed = rawUrl.trim();
    if (!trimmed || !/^https?:\/\//i.test(trimmed)) {
      return false;
    }
    var UrlCtor = getUrlConstructor();
    if (UrlCtor) {
      try {
        var parsed = new UrlCtor(trimmed);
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
    var match = trimmed.match(/^https?:\/\/([^/?#]+)(?:[/?#].*)?$/i);
    if (!match) {
      return false;
    }
    var authority = match[1];
    var atIdx = authority.lastIndexOf('@');
    var hostPort = atIdx >= 0 ? authority.slice(atIdx + 1) : authority;
    var host = hostPort.replace(/:\d+$/, '');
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
    var ranges = Array.isArray(selection.ranges)
      ? selection.ranges
      : typeof selection.from === 'number' && typeof selection.to === 'number'
        ? [selection]
        : null;
    if (!ranges) {
      return false;
    }
    for (var i = 0; i < ranges.length; i += 1) {
      var range = ranges[i];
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
    if (!state || !state.selection || !line) {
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
      title: 'Cmd/Ctrl+Click to open ' + url,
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
    var line = state.doc.lineAt(node.from);
    addLineSpec(line.from, 'cm-md-h' + level);
    var onLine = hasFocus && isSelectionOnLine(state, line);

    var child = node.firstChild;
    while (child) {
      if (child.name === 'HeaderMark') {
        if (child.from === node.from) {
          var openTo = child.to;
          if (openTo < line.to && isHorizontalWhitespace(state.sliceDoc(openTo, openTo + 1))) {
            openTo += 1;
          }
          emitSyntaxOrHide(specs, child.from, openTo, onLine);
        } else {
          var closeFrom = child.from;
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
    var startNum = state.doc.lineAt(node.from).number;
    var endNum = state.doc.lineAt(node.to).number;
    if (typeof minLineNum === 'number' && startNum < minLineNum) {
      startNum = minLineNum;
    }
    if (typeof maxLineNum === 'number' && endNum > maxLineNum) {
      endNum = maxLineNum;
    }
    for (var ln = startNum; ln <= endNum; ln += 1) {
      addLineSpec(state.doc.line(ln).from, 'cm-md-quote');
    }
  }

  function addQuoteMarkSpecs(state, node, hasFocus, specs, quoteLinePrefixEnd) {
    var line = state.doc.lineAt(node.from);
    var to = node.to;
    if (to < line.to && state.sliceDoc(to, to + 1) === ' ') {
      to += 1;
    }
    var prevEnd = quoteLinePrefixEnd.get(line.from) || line.from;
    if (to > prevEnd) {
      quoteLinePrefixEnd.set(line.from, to);
    }
    emitSyntaxOrHide(specs, node.from, to, hasFocus && isSelectionOnLine(state, line));
  }

  function addHorizontalRuleSpecs(state, node, hasFocus, specs, quoteLinePrefixEnd) {
    var line = state.doc.lineAt(node.from);
    var quoteEnd = quoteLinePrefixEnd.get(line.from);
    var from = quoteEnd && quoteEnd > line.from ? Math.max(quoteEnd, node.from) : line.from;
    var to = line.to;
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
    var marks = [];
    var child = node.firstChild;
    while (child) {
      if (child.name === config.markName) {
        marks.push({ from: child.from, to: child.to });
      }
      child = child.nextSibling;
    }
    if (marks.length < 2) {
      return;
    }
    var openMark = marks[0];
    var closeMark = marks[marks.length - 1];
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
    var openBracket = null;
    var closeBracket = null;
    var openParen = null;
    var closeParen = null;
    var urlNode = null;
    var titleNode = null;

    var child = node.firstChild;
    while (child) {
      if (child.name === 'LinkMark') {
        var markText = state.sliceDoc(child.from, child.to);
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

    var rawUrl = urlNode ? state.sliceDoc(urlNode.from, urlNode.to) : '';
    if (
      rawUrl.length >= 2 &&
      rawUrl.charAt(0) === '<' &&
      rawUrl.charAt(rawUrl.length - 1) === '>'
    ) {
      rawUrl = rawUrl.slice(1, -1);
    }
    var safe = isSafeHttpUrl(rawUrl);

    if (openBracket.to < closeBracket.from) {
      var textSpec = {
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
    var openMark = null;
    var closeMark = null;
    var urlNode = null;

    var child = node.firstChild;
    while (child) {
      if (child.name === 'LinkMark') {
        var markText = state.sliceDoc(child.from, child.to);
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
      var rawUrl = state.sliceDoc(urlNode.from, urlNode.to);
      var urlSpec = {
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
    var listMark = null;
    var taskNode = null;
    var child = node.firstChild;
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
      var taskMarker = null;
      var taskChild = taskNode.firstChild;
      while (taskChild) {
        if (taskChild.name === 'TaskMarker') {
          taskMarker = taskChild;
          break;
        }
        taskChild = taskChild.nextSibling;
      }
      if (taskMarker) {
        var markerFrom = listMark.from;
        var markerTo = taskMarker.to;
        var markerText = state.sliceDoc(taskMarker.from, taskMarker.to);
        var checked = markerText === '[x]' || markerText === '[X]';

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
          var bodyFrom = taskMarker.to;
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

    var markText = state.sliceDoc(listMark.from, listMark.to);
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
    var raw = [];
    for (var i = 0; i < visibleRanges.length; i += 1) {
      var r = visibleRanges[i];
      if (!r || typeof r.from !== 'number' || typeof r.to !== 'number') {
        continue;
      }
      var from = Math.max(0, Math.min(r.from, doc.length));
      var to = Math.max(0, Math.min(r.to, doc.length));
      if (from > to) {
        continue;
      }
      var startLine = doc.lineAt(from);
      var endLine = doc.lineAt(to);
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
      raw.sort(function (a, b) {
        return a.from - b.from || a.to - b.to;
      });
    }
    var merged = [raw[0]];
    for (var j = 1; j < raw.length; j += 1) {
      var prev = merged[merged.length - 1];
      var curr = raw[j];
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

    var lineIntervals = [];
    for (var i = 0; i < listItems.length; i += 1) {
      var item = listItems[i];
      if (item.depth < 2) {
        continue;
      }
      var startLn = state.doc.lineAt(item.from).number;
      if (startLn < minLineNum) {
        startLn = minLineNum;
      }
      var endLn = state.doc.lineAt(item.to).number;
      if (endLn > maxLineNum) {
        endLn = maxLineNum;
      }
      if (startLn > endLn) {
        continue;
      }
      var prevInterval = lineIntervals.length > 0 ? lineIntervals[lineIntervals.length - 1] : null;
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

    var activeStack = [];
    var itemIdx = 0;
    var fencedIdx = 0;

    for (var iv = 0; iv < lineIntervals.length; iv += 1) {
      var interval = lineIntervals[iv];
      for (var ln = interval.start; ln <= interval.end; ln += 1) {
        var line = state.doc.line(ln);
        var scanStart = quoteLinePrefixEnd.get(line.from) || line.from;
        var lineText = line.text;
        var relStart = scanStart - line.from;
        var relPos = relStart;
        while (relPos < lineText.length && isHorizontalWhitespace(lineText.charAt(relPos))) {
          relPos += 1;
        }
        var firstNonWs = line.from + relPos;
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
          var candidate = listItems[itemIdx];
          itemIdx += 1;
          if (candidate.to >= firstNonWs) {
            activeStack.push(candidate);
          }
        }

        var depthAtContent = activeStack.length > 0 ? activeStack[activeStack.length - 1].depth : 0;
        var nestingDepth = depthAtContent - 1;
        if (nestingDepth <= 0) {
          continue;
        }

        var guidesEmitted = 0;
        var relGuidePos = relStart;
        while (relGuidePos < relPos && guidesEmitted < nestingDepth) {
          var ch = lineText.charAt(relGuidePos);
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
    var startA = a.kind === 'line' ? a.pos : a.from;
    var startB = b.kind === 'line' ? b.pos : b.from;
    if (startA !== startB) {
      return startA - startB;
    }
    var orderA = specKindOrder(a);
    var orderB = specKindOrder(b);
    if (orderA !== orderB) {
      return orderA - orderB;
    }
    var endA = a.kind === 'line' ? a.pos : a.to;
    var endB = b.kind === 'line' ? b.pos : b.to;
    if (endA !== endB) {
      return endA - endB;
    }
    var depthDiff = (a.depth || 0) - (b.depth || 0);
    if (depthDiff !== 0) {
      return depthDiff;
    }
    var labelA = a.className || a.widget || '';
    var labelB = b.className || b.widget || '';
    if (labelA < labelB) return -1;
    if (labelA > labelB) return 1;
    return 0;
  }

  function computeLivePreviewSpecsRaw(state, resolvedCm, options) {
    if (!state || !state.doc || state.doc.length === 0) {
      return [];
    }
    if (!resolvedCm || typeof resolvedCm.syntaxTree !== 'function') {
      return [];
    }

    var tree = resolvedCm.syntaxTree(state);
    if (!tree) {
      return [];
    }

    var ranges = normalizeVisibleRanges(options && options.visibleRanges, state.doc);
    if (ranges.length === 0) {
      return [];
    }

    var hasFocus = !options || options.hasFocus !== false;
    var specs = [];
    var seenLineClasses = new Set();
    var seenNodes = ranges.length > 1 ? new Set() : null;

    function addLineSpec(pos, className) {
      var key = pos + ':' + className;
      if (seenLineClasses.has(key)) {
        return;
      }
      seenLineClasses.add(key);
      specs.push({ kind: 'line', pos: pos, className: className });
    }

    for (var rIdx = 0; rIdx < ranges.length; rIdx += 1) {
      var range = ranges[rIdx];
      var rangeFrom = range.from;
      var rangeTo = range.to;
      var minLineNum = range.minLineNum;
      var maxLineNum = range.maxLineNum;
      var inlineRevealStack = [];
      var listItemDepth = 0;
      var listItems = [];
      var fencedRanges = [];
      var quoteLinePrefixEnd = new Map();

      tree.iterate({
        from: rangeFrom,
        to: rangeTo,
        enter: function (nodeRef) {
          var name = nodeRef.name;

          if (name === 'FencedCode') {
            fencedRanges.push({ from: nodeRef.from, to: nodeRef.to });
            return false;
          }

          if (INLINE_CONTAINER_TYPES[name]) {
            var parentRevealed =
              inlineRevealStack.length > 0 && inlineRevealStack[inlineRevealStack.length - 1];
            var revealed =
              hasFocus &&
              (parentRevealed || isSelectionInRange(state.selection, nodeRef.from, nodeRef.to));
            inlineRevealStack.push(revealed);

            if (seenNodes) {
              var inlineKey = name + ':' + nodeRef.from + ':' + nodeRef.to;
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
            var level = name.charAt(10);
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
            var parent = nodeRef.node.parent;
            if (!parent || (parent.name !== 'Link' && parent.name !== 'Autolink')) {
              var rawUrl = state.sliceDoc(nodeRef.from, nodeRef.to);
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
        leave: function (nodeRef) {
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
    var resolvedCm = resolveCodeMirror(cm);
    var specs = computeLivePreviewSpecsRaw(state, resolvedCm, options);
    specs.sort(compareSpecs);
    return specs;
  }

  var DELIMITER_PAIRS = {
    '*': '*',
    _: '_',
    '`': '`',
    '~': '~',
    '[': ']',
  };

  var CLAIMED_MOD_KEYS = {
    b: true,
    i: true,
    k: true,
    '`': true,
  };

  function isHorizontalRuleLine(text) {
    return /^[ \t]*([-*_])(?:[ \t]*\1){2,}[ \t]*$/.test(text);
  }

  function isInFencedCode(state, pos) {
    var resolvedCm = resolveCodeMirror();
    if (!resolvedCm || typeof resolvedCm.syntaxTree !== 'function') {
      return false;
    }
    var tree = resolvedCm.syntaxTree(state);
    if (!tree || typeof tree.resolveInner !== 'function') {
      return false;
    }
    var node = tree.resolveInner(pos, -1);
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
    var resolvedCm = resolveCodeMirror(cm);
    if (
      resolvedCm &&
      resolvedCm.EditorView &&
      resolvedCm.EditorView.editable &&
      typeof state.facet === 'function'
    ) {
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
    var taskMatch = text.match(/^([ \t]*)([-*+])[ \t]+\[[ xX]\](?:[ \t]+|$)/);
    if (taskMatch) {
      return {
        kind: 'task',
        prefixLen: taskMatch[0].length,
        nextPrefix: taskMatch[1] + taskMatch[2] + ' [ ] ',
      };
    }
    var bulletMatch = text.match(/^([ \t]*)([-*+])[ \t]+/);
    if (bulletMatch) {
      return {
        kind: 'bullet',
        prefixLen: bulletMatch[0].length,
        nextPrefix: bulletMatch[1] + bulletMatch[2] + ' ',
      };
    }
    var orderedMatch = text.match(/^([ \t]*)(\d+)([.)])[ \t]+/);
    if (orderedMatch) {
      var nextNum = parseInt(orderedMatch[2], 10) + 1;
      return {
        kind: 'ordered',
        prefixLen: orderedMatch[0].length,
        nextPrefix: orderedMatch[1] + String(nextNum) + orderedMatch[3] + ' ',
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
    if (!state || !state.doc || !state.selection || state.selection.ranges.length !== 1) {
      return null;
    }
    var range = state.selection.main;
    var line = state.doc.lineAt(range.from);
    if (range.to > line.to || isInFencedCode(state, range.from)) {
      return null;
    }

    var offset = range.from - line.from;
    var text = line.text;

    var quoteMatch = text.match(/^([ \t]*(?:>[ \t]?)+)/);
    if (quoteMatch) {
      var quotePrefix = quoteMatch[1];
      if (offset < quotePrefix.length) {
        return null;
      }
      var innerText = text.slice(quotePrefix.length);
      var innerList = matchListOrTaskPrefix(innerText);
      if (innerList) {
        var listOffset = offset - quotePrefix.length;
        if (listOffset < innerList.prefixLen) {
          return null;
        }
        if (innerText.slice(innerList.prefixLen).trim() === '') {
          return buildClearRangeSpec(line.from + quotePrefix.length, line.to);
        }
        return buildInsertContinuationSpec(range, '\n' + quotePrefix + innerList.nextPrefix);
      }
      if (innerText.trim() === '') {
        return buildClearRangeSpec(line.from, line.to);
      }
      var lastCh = quotePrefix.charAt(quotePrefix.length - 1);
      var normalizedQuote = isHorizontalWhitespace(lastCh) ? quotePrefix : quotePrefix + ' ';
      return buildInsertContinuationSpec(range, '\n' + normalizedQuote);
    }

    var listInfo = matchListOrTaskPrefix(text);
    if (!listInfo || offset < listInfo.prefixLen) {
      return null;
    }
    if (text.slice(listInfo.prefixLen).trim() === '') {
      return buildClearRangeSpec(line.from, line.to);
    }
    return buildInsertContinuationSpec(range, '\n' + listInfo.nextPrefix);
  }

  /**
   * Indents or outdents list lines (bullet, ordered, task) by 2 spaces (or leading tab).
   * Returns null outside list lines so Tab / Shift-Tab lets focus escape the editor naturally.
   * @param {object} state
   * @param {boolean} [outdent]
   * @returns {object | null}
   */
  function computeSmartTab(state, outdent) {
    if (!state || !state.doc || !state.selection) {
      return null;
    }
    var range = state.selection.main;
    var startLineNum = state.doc.lineAt(range.from).number;
    var endLineNum = state.doc.lineAt(range.to).number;
    if (!range.empty && endLineNum > startLineNum && range.to === state.doc.line(endLineNum).from) {
      endLineNum -= 1;
    }

    var listLines = [];
    for (var ln = startLineNum; ln <= endLineNum; ln += 1) {
      var line = state.doc.line(ln);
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

    var changes = [];
    for (var i = 0; i < listLines.length; i += 1) {
      var targetLine = listLines[i];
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

    var changeSet = state.changes(changes);
    return {
      changes: changes,
      selection: state.selection.map(changeSet, outdent ? -1 : 1),
      scrollIntoView: true,
      userEvent: outdent ? 'delete' : 'input',
    };
  }

  function countContiguousChars(docSliceFn, startPos, step, ch, limit) {
    var count = 0;
    var pos = startPos;
    while (pos >= 0 && pos < limit) {
      var nextPos = step > 0 ? pos : pos - 1;
      if (nextPos < 0 || nextPos + 1 > limit || docSliceFn(nextPos, nextPos + 1) !== ch) {
        break;
      }
      count += 1;
      pos += step;
    }
    return count;
  }

  function hasBalancedSingleStarOutside(state, from, to) {
    var docLen = state.doc.length;
    var slice = function (a, b) {
      return state.sliceDoc(a, b);
    };
    var beforeCount = countContiguousChars(slice, from, -1, '*', docLen);
    var afterCount = countContiguousChars(slice, to, 1, '*', docLen);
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
    if (!state || !state.doc || !state.selection || typeof marker !== 'string' || !marker) {
      return { changes: [] };
    }
    var range = state.selection.main;
    var mLen = marker.length;

    if (range.empty) {
      return {
        changes: { from: range.from, to: range.to, insert: marker + marker },
        selection: { anchor: range.from + mLen },
        scrollIntoView: true,
        userEvent: 'input',
      };
    }

    var from = range.from;
    var to = range.to;
    var docLen = state.doc.length;

    var hasOutside =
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

    var selected = state.sliceDoc(from, to);
    if (
      selected.length >= mLen * 2 &&
      selected.slice(0, mLen) === marker &&
      selected.slice(selected.length - mLen) === marker
    ) {
      var canUnwrapInside = false;
      if (marker === '*') {
        var lead = 0;
        var trail = 0;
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
    if (!state || !state.doc || !state.selection) {
      return { changes: [] };
    }
    var range = state.selection.main;
    var from = range.from;
    var to = range.to;

    if (range.empty) {
      return {
        changes: { from: from, to: to, insert: '[](url)' },
        selection: { anchor: from + 1 },
        scrollIntoView: true,
        userEvent: 'input',
      };
    }

    var selected = state.sliceDoc(from, to);
    if (isSafeHttpUrl(selected)) {
      var cleanUrl = selected.trim();
      return {
        changes: { from: from, to: to, insert: '[](' + cleanUrl + ')' },
        selection: { anchor: from + 1 },
        scrollIntoView: true,
        userEvent: 'input',
      };
    }

    var inserted = '[' + selected + '](url)';
    var urlStart = from + 1 + selected.length + 2;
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
      !state ||
      !state.doc ||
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

    var close = DELIMITER_PAIRS[text];
    var main = state.selection ? state.selection.main : null;
    var sel =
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

    var slice = state.sliceDoc(markerFrom, markerTo);
    var bracketFrom = -1;
    var bracketText = '';

    if (/^\[[ xX]\]$/.test(slice)) {
      bracketFrom = markerFrom;
      bracketText = slice;
    } else {
      var prefixMatch = slice.match(/^[-*+][ \t]+(\[[ xX]\])$/);
      if (prefixMatch) {
        bracketText = prefixMatch[1];
        bracketFrom = markerTo - 3;
      }
    }

    if (bracketFrom < 0) {
      return null;
    }

    var nextChar = bracketText === '[ ]' ? 'x' : ' ';
    return {
      changes: { from: bracketFrom + 1, to: bracketFrom + 2, insert: nextChar },
      userEvent: 'input',
    };
  }

  function isClaimedModShortcut(event) {
    if (!event || event.altKey || event.shiftKey) {
      return false;
    }
    var platform = null;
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
    var hasMod;
    if (platform !== null) {
      var isMac = /Mac|iPod|iPhone|iPad/i.test(platform);
      hasMod = isMac
        ? Boolean(event.metaKey) && !event.ctrlKey
        : Boolean(event.ctrlKey) && !event.metaKey;
    } else {
      hasMod = Boolean(event.metaKey) !== Boolean(event.ctrlKey);
    }
    if (!hasMod) {
      return false;
    }
    var key = typeof event.key === 'string' ? event.key.toLowerCase() : '';
    return Object.hasOwn(CLAIMED_MOD_KEYS, key) || event.code === 'Backquote';
  }

  function makeCommandHandler(resolvedCm, computeFn) {
    return function (view) {
      if (!view || !isEditorEditable(view.state, resolvedCm)) {
        return false;
      }
      var spec = computeFn(view.state);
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
    var resolvedCm = resolveCodeMirror(cm);
    if (!resolvedCm || !resolvedCm.keymap || !resolvedCm.Prec || !resolvedCm.EditorView) {
      return [];
    }

    var bindings = [
      { key: 'Enter', run: makeCommandHandler(resolvedCm, computeSmartEnter) },
      {
        key: 'Tab',
        run: makeCommandHandler(resolvedCm, function (s) {
          return computeSmartTab(s, false);
        }),
      },
      {
        key: 'Shift-Tab',
        run: makeCommandHandler(resolvedCm, function (s) {
          return computeSmartTab(s, true);
        }),
      },
      {
        key: 'Mod-b',
        run: makeCommandHandler(resolvedCm, function (s) {
          return computeToggleInlineWrap(s, '**');
        }),
      },
      {
        key: 'Mod-i',
        run: makeCommandHandler(resolvedCm, function (s) {
          return computeToggleInlineWrap(s, '*');
        }),
      },
      {
        key: 'Mod-`',
        run: makeCommandHandler(resolvedCm, function (s) {
          return computeToggleInlineWrap(s, '`');
        }),
      },
      { key: 'Mod-k', run: makeCommandHandler(resolvedCm, computeInsertLink) },
    ];

    // @codemirror/lang-markdown registers its own Enter binding at Prec.high; Prec.highest
    // ensures our smart list/task Enter and Tab passthrough run first regardless of extension order.
    var extensions = [resolvedCm.Prec.highest(resolvedCm.keymap.of(bindings))];
    if (typeof resolvedCm.EditorView.domEventHandlers === 'function') {
      extensions.push(
        resolvedCm.EditorView.domEventHandlers({
          keydown: function (event, view) {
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

  var NOTES_MODE_STORAGE_KEY = 'agy-todo.notes-mode';
  var EXTERNAL_SYNC_USER_EVENT = 'externalSync';
  var widgetClassCache = typeof WeakMap === 'function' ? new WeakMap() : null;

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
      if (root && root.localStorage) {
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
      var target = resolveStorage(storage);
      if (!target || typeof target.getItem !== 'function') {
        return 'live';
      }
      var raw = target.getItem(NOTES_MODE_STORAGE_KEY);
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
    var normalized = normalizeNotesMode(mode);
    try {
      var target = resolveStorage(storage);
      if (target && typeof target.setItem === 'function') {
        target.setItem(NOTES_MODE_STORAGE_KEY, normalized);
      }
    } catch (_err) {
      // Ignore storage quota or sandbox access errors.
    }
  }

  function getWidgetConstructors(resolvedCm) {
    if (!resolvedCm || !resolvedCm.WidgetType) {
      return null;
    }
    var BaseWidget = resolvedCm.WidgetType;
    if (widgetClassCache && widgetClassCache.has(BaseWidget)) {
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
        var locked = Boolean(this.disabled) || !isEditorEditable(view && view.state, resolvedCm);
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
        var input = document.createElement('input');
        input.type = 'checkbox';
        input.setAttribute('type', 'checkbox');
        input.className = 'cm-md-checkbox';
        input.setAttribute('aria-label', 'Toggle task');
        this.updateDOM(input, view);

        input.addEventListener('mousedown', function (event) {
          if (event && typeof event.preventDefault === 'function') {
            event.preventDefault();
          }
        });

        input.addEventListener('change', function () {
          var meta = input._agyCheckboxState;
          if (!view || !view.state || !isEditorEditable(view.state, resolvedCm)) {
            input.checked = Boolean(meta && meta.checked);
            return;
          }
          var spec = computeToggleTask(view.state, meta.markerFrom, meta.markerTo);
          if (!spec) {
            input.checked = Boolean(meta && meta.checked);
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
        var span = document.createElement('span');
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
        var span = document.createElement('span');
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
        var span = document.createElement('span');
        span.className = 'cm-md-indent-guide';
        span.setAttribute('aria-hidden', 'true');
        return span;
      }
    }

    var ctors = {
      CheckboxWidget: CheckboxWidget,
      BulletWidget: BulletWidget,
      HorizontalRuleWidget: HorizontalRuleWidget,
      IndentGuideWidget: IndentGuideWidget,
    };
    if (widgetClassCache) {
      widgetClassCache.set(BaseWidget, ctors);
    }
    return ctors;
  }

  function splitCrossLineHideSpecs(spec, doc, out) {
    var from = Math.max(0, Math.min(spec.from, doc.length));
    var to = Math.max(0, Math.min(spec.to, doc.length));
    if (from >= to) {
      return;
    }
    var startLine = doc.lineAt(from);
    var endLine = doc.lineAt(to);
    if (startLine.number === endLine.number) {
      out.push({ kind: 'hide', from: from, to: to });
      return;
    }
    for (var ln = startLine.number; ln <= endLine.number; ln += 1) {
      var line = doc.line(ln);
      var segFrom = Math.max(from, line.from);
      var segTo = Math.min(to, line.to);
      if (segFrom < segTo) {
        out.push({ kind: 'hide', from: segFrom, to: segTo });
      }
    }
  }

  function normalizeSpecsForDecorationSet(specs, doc) {
    if (!Array.isArray(specs) || specs.length === 0) {
      return [];
    }
    var out = [];
    for (var i = 0; i < specs.length; i += 1) {
      var spec = specs[i];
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
      var from = doc ? Math.max(0, Math.min(spec.from, doc.length)) : Math.max(0, spec.from);
      var to = doc ? Math.max(0, Math.min(spec.to, doc.length)) : Math.max(0, spec.to);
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

    var resolved = [];
    var lastReplaceEnd = -1;
    var needsResort = false;
    for (var j = 0; j < out.length; j += 1) {
      var item = out[j];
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
    var resolvedCm = resolveCodeMirror(cm);
    if (
      !resolvedCm ||
      !resolvedCm.RangeSetBuilder ||
      !resolvedCm.Decoration ||
      !resolvedCm.WidgetType
    ) {
      return null;
    }
    var opts = options || {};
    var widgets = getWidgetConstructors(resolvedCm);
    var normalized = normalizeSpecsForDecorationSet(specs, opts.doc || null);
    var builder = new resolvedCm.RangeSetBuilder();

    for (var i = 0; i < normalized.length; i += 1) {
      var spec = normalized[i];
      if (spec.kind === 'line') {
        builder.add(spec.pos, spec.pos, resolvedCm.Decoration.line({ class: spec.className }));
      } else if (spec.kind === 'hide') {
        builder.add(spec.from, spec.to, resolvedCm.Decoration.replace({}));
      } else if (spec.kind === 'mark') {
        var markConfig = { class: spec.className };
        if (spec.attrs) {
          markConfig.attributes = spec.attrs;
        }
        builder.add(spec.from, spec.to, resolvedCm.Decoration.mark(markConfig));
      } else if (spec.kind === 'widget') {
        var widgetInstance = createWidgetForSpec(widgets, spec, Boolean(opts.disabled));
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
    var resolvedCm = resolveCodeMirror(cm);
    if (!state || !resolvedCm) {
      return null;
    }
    var opts = options || {};
    var specs = computeLivePreviewSpecsRaw(state, resolvedCm, {
      hasFocus: opts.hasFocus !== false,
      visibleRanges: opts.visibleRanges,
    });
    return buildDecorationsFromSpecs(specs, resolvedCm, {
      doc: state.doc,
      disabled: !isEditorEditable(state, resolvedCm),
    });
  }

  function createLivePreviewPlugin(resolvedCm) {
    if (!resolvedCm || !resolvedCm.ViewPlugin) {
      return [];
    }
    return resolvedCm.ViewPlugin.fromClass(
      class {
        constructor(view) {
          this.hasFocus = Boolean(view && view.hasFocus);
          this.decorations =
            buildDecorationSet(view.state, resolvedCm, {
              hasFocus: this.hasFocus,
              visibleRanges: view && view.visibleRanges,
            }) || resolvedCm.Decoration.none;
        }

        update(update) {
          var nextFocus = Boolean(update && update.view && update.view.hasFocus);
          var editableChanged =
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
                visibleRanges: update.view && update.view.visibleRanges,
              }) || resolvedCm.Decoration.none;
          }
        }
      },
      {
        decorations: function (value) {
          return value.decorations;
        },
      },
    );
  }

  function createSourceHighlightExtension(resolvedCm) {
    if (
      !resolvedCm ||
      !resolvedCm.HighlightStyle ||
      !resolvedCm.syntaxHighlighting ||
      !resolvedCm.tags
    ) {
      return [];
    }
    var t = resolvedCm.tags;
    var style = resolvedCm.HighlightStyle.define([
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
    var resolvedCm = resolveCodeMirror(cm);
    if (!resolvedCm) {
      return [];
    }
    return normalizeNotesMode(mode) === 'source'
      ? createSourceHighlightExtension(resolvedCm)
      : createLivePreviewPlugin(resolvedCm);
  }

  function buildEditableExtension(disabled, resolvedCm) {
    var exts = [];
    if (resolvedCm.EditorState && resolvedCm.EditorState.readOnly) {
      exts.push(resolvedCm.EditorState.readOnly.of(Boolean(disabled)));
    }
    if (resolvedCm.EditorView && resolvedCm.EditorView.editable) {
      exts.push(resolvedCm.EditorView.editable.of(!disabled));
    }
    return exts;
  }

  function findLinkHrefElement(target) {
    var cur = target;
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
    var linkEl = findLinkHrefElement(event.target);
    if (!linkEl || typeof linkEl.getAttribute !== 'function') {
      return false;
    }
    var rawHref = linkEl.getAttribute('data-md-href');
    if (!isSafeHttpUrl(rawHref)) {
      return false;
    }
    if (typeof event.preventDefault === 'function') {
      event.preventDefault();
    }
    var cleanHref = rawHref.trim();
    var openUrl =
      options && typeof options.openUrl === 'function' ? options.openUrl : openExternalUrlFallback;
    openUrl(cleanHref);
    return true;
  }

  function buildDelimiterWrapFilter(resolvedCm) {
    if (!resolvedCm.EditorState || !resolvedCm.EditorState.transactionFilter) {
      return [];
    }
    return resolvedCm.EditorState.transactionFilter.of(function (tr) {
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
      var selection = tr.startState.selection;
      if (
        !selection ||
        !selection.ranges ||
        selection.ranges.length !== 1 ||
        selection.main.empty
      ) {
        return tr;
      }
      var sel = selection.main;
      var changeCount = 0;
      var changeFrom = -1;
      var changeTo = -1;
      var insertedText = '';
      tr.changes.iterChanges(function (fromA, toA, _fromB, _toB, inserted) {
        changeCount += 1;
        changeFrom = fromA;
        changeTo = toA;
        insertedText = inserted.toString();
      });
      if (changeCount !== 1 || changeFrom !== sel.from || changeTo !== sel.to) {
        return tr;
      }
      var wrapSpec = computeDelimiterWrap(tr.startState, sel.from, sel.to, insertedText);
      return wrapSpec || tr;
    });
  }

  function buildExternalSyncUpdateListener(resolvedCm, onChange, options) {
    if (!resolvedCm.EditorView || !resolvedCm.EditorView.updateListener) {
      return [];
    }
    var deferValue = Boolean(
      (options && options.deferChangeValue) ||
        (typeof onChange === 'function' && onChange.length === 0),
    );
    return resolvedCm.EditorView.updateListener.of(function (viewUpdate) {
      if (!viewUpdate || !viewUpdate.docChanged || typeof onChange !== 'function') {
        return;
      }
      var txs = viewUpdate.transactions;
      var isExternal =
        Array.isArray(txs) &&
        txs.length > 0 &&
        txs.every(function (tr) {
          return (
            tr && typeof tr.isUserEvent === 'function' && tr.isUserEvent(EXTERNAL_SYNC_USER_EVENT)
          );
        });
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
    var opts = options || {};
    var resolvedCm = resolveCodeMirror(opts.cm);
    if (!resolvedCm) {
      return [];
    }

    var modeCompartment =
      opts.modeCompartment || (resolvedCm.Compartment ? new resolvedCm.Compartment() : null);
    var editableCompartment =
      opts.editableCompartment || (resolvedCm.Compartment ? new resolvedCm.Compartment() : null);
    var mode = normalizeNotesMode(opts.mode);
    var disabled = Boolean(opts.disabled);
    var extensions = [];

    if (typeof resolvedCm.markdown === 'function') {
      var mdExts = [];
      if (resolvedCm.Strikethrough) mdExts.push(resolvedCm.Strikethrough);
      if (resolvedCm.TaskList) mdExts.push(resolvedCm.TaskList);
      if (resolvedCm.Autolink) mdExts.push(resolvedCm.Autolink);
      extensions.push(resolvedCm.markdown({ extensions: mdExts }));
    }

    extensions.push(createNotesKeymap(resolvedCm));

    var baseKeymap = [];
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
    if (resolvedCm.EditorView && resolvedCm.EditorView.lineWrapping) {
      extensions.push(resolvedCm.EditorView.lineWrapping);
    }
    if (
      typeof opts.placeholderText === 'string' &&
      opts.placeholderText &&
      typeof resolvedCm.placeholder === 'function'
    ) {
      extensions.push(resolvedCm.placeholder(opts.placeholderText));
    }
    if (resolvedCm.EditorView && resolvedCm.EditorView.contentAttributes) {
      extensions.push(
        resolvedCm.EditorView.contentAttributes.of({
          'aria-label': opts.ariaLabel || 'Project notes',
        }),
      );
    }

    var modeExt = buildModeExtension(mode, resolvedCm);
    extensions.push(modeCompartment ? modeCompartment.of(modeExt) : modeExt);

    var editableExt = buildEditableExtension(disabled, resolvedCm);
    extensions.push(editableCompartment ? editableCompartment.of(editableExt) : editableExt);

    extensions.push(buildDelimiterWrapFilter(resolvedCm));

    if (resolvedCm.EditorView && typeof resolvedCm.EditorView.domEventHandlers === 'function') {
      var domHandlers = {
        mousedown: function (event) {
          return handleLinkClick(event, { openUrl: opts.openUrl });
        },
      };
      if (typeof opts.onFocus === 'function') {
        domHandlers.focus = function () {
          opts.onFocus();
          return false;
        };
      }
      if (typeof opts.onBlur === 'function') {
        domHandlers.blur = function (event, view) {
          var related = event ? event.relatedTarget : null;
          if (
            related &&
            view &&
            view.dom &&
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
    if (!el || !el.classList || typeof el.classList.toggle !== 'function') {
      return;
    }
    el.classList.toggle(className, Boolean(force));
  }

  function syncModeToggleUi(mode, mountEl, modeToggleEl) {
    var isSource = mode === 'source';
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
    if (opts && opts.window) {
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
    var mountEl = opts.mountEl || null;
    var fallbackEl = opts.fallbackEl || null;
    var modeToggleEl = opts.modeToggleEl || null;
    var currentMode = initialMode;
    var destroyed = false;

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
      var normalized = normalizeNotesMode(nextMode);
      var changed = normalized !== currentMode;
      currentMode = normalized;
      syncModeToggleUi(currentMode, mountEl, modeToggleEl);
      saveNotesMode(currentMode, opts.storage);
      if (changed && typeof opts.onModeChange === 'function') {
        opts.onModeChange(currentMode);
      }
    }

    return {
      getValue: function () {
        return fallbackEl ? String(fallbackEl.value || '') : '';
      },
      setValue: function (nextText) {
        var text = typeof nextText === 'string' ? nextText : '';
        if (fallbackEl && fallbackEl.value !== text) {
          fallbackEl.value = text;
        }
      },
      setDisabled: function (disabled) {
        if (fallbackEl) {
          fallbackEl.disabled = Boolean(disabled);
        }
      },
      isFocused: function () {
        return Boolean(
          fallbackEl && typeof document !== 'undefined' && document.activeElement === fallbackEl,
        );
      },
      getMode: function () {
        return currentMode;
      },
      setMode: setMode,
      focus: function () {
        if (fallbackEl && typeof fallbackEl.focus === 'function') {
          fallbackEl.focus();
        }
      },
      destroy: function () {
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
      isRichMode: function () {
        return false;
      },
    };
  }

  /**
   * Mounts a CodeMirror 6 Live Preview / Source hybrid Markdown notes editor into `mountEl`
   * when CodeMirror 6 and browser Range APIs are available, or falls back cleanly to `fallbackEl`.
   * @param {object} options
   * @returns {object}
   */
  function createNotesEditor(options) {
    var opts = options || {};
    var mountEl = opts.mountEl || null;
    var fallbackEl = opts.fallbackEl || null;
    var modeToggleEl = opts.modeToggleEl || null;
    var currentMode = opts.initialMode
      ? normalizeNotesMode(opts.initialMode)
      : loadSavedNotesMode(opts.storage);
    var resolvedCm = opts.cm === null || opts.cm === false ? null : resolveCodeMirror(opts.cm);

    var canMountRich =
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

    var modeCompartment = new resolvedCm.Compartment();
    var editableCompartment = new resolvedCm.Compartment();
    var isDisabled = Boolean(opts.disabled);
    var destroyed = false;
    var blurFlushed = false;
    var focusSyncTimer = null;
    var placeholderText =
      typeof opts.placeholderText === 'string'
        ? opts.placeholderText
        : fallbackEl && typeof fallbackEl.placeholder === 'string'
          ? fallbackEl.placeholder
          : '';
    var ariaLabel =
      typeof opts.ariaLabel === 'string' && opts.ariaLabel
        ? opts.ariaLabel
        : (fallbackEl &&
            typeof fallbackEl.getAttribute === 'function' &&
            fallbackEl.getAttribute('aria-label')) ||
          'Project notes';
    var initialDoc =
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

    var deferChangeValue = Boolean(
      opts.deferChangeValue || (typeof opts.onChange === 'function' && opts.onChange.length === 0),
    );

    function buildCurrentState(docText) {
      var extensions = buildEditorExtensions({
        cm: resolvedCm,
        mode: currentMode,
        disabled: isDisabled,
        placeholderText: placeholderText,
        ariaLabel: ariaLabel,
        modeCompartment: modeCompartment,
        editableCompartment: editableCompartment,
        deferChangeValue: deferChangeValue,
        onChange: function (value, viewUpdate) {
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

    var view = new resolvedCm.EditorView({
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

    var win = resolveWindowTarget(opts);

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
      var hadDomFocus = Boolean(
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
      var normalized = normalizeNotesMode(nextMode);
      var changed = normalized !== currentMode;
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
      getValue: function () {
        return view.state.doc.toString();
      },
      setValue: function (nextText, setOpts) {
        if (destroyed) {
          return;
        }
        var text = typeof nextText === 'string' ? nextText : '';
        var resetHistory = Boolean(setOpts && setOpts.resetHistory);
        if (resetHistory) {
          view.setState(buildCurrentState(text));
          return;
        }
        var current = view.state.doc.toString();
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
      setDisabled: function (disabled) {
        if (destroyed) {
          return;
        }
        var nextDisabled = Boolean(disabled);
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
      isFocused: function () {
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
      getMode: function () {
        return currentMode;
      },
      setMode: setMode,
      focus: function () {
        if (!destroyed && typeof view.focus === 'function') {
          markFocusActive();
          view.focus();
        }
      },
      destroy: function () {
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
      isRichMode: function () {
        return true;
      },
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
