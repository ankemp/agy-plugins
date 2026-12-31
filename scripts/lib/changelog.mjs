import fs from 'node:fs';

export const CHANGELOG_HEADING_RE =
  /^## v(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?) - (\d{4}-\d{2}-\d{2})(?: \(([A-Za-z0-9._-]+)\))?$/;

const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/;
const NUMERIC_ID_RE = /^\d+$/;
const SUBSECTION_HEADING_RE = /^###\s+(.+?)\s*$/;
const TOP_BULLET_RE = /^-\s+(.*)$/;
const CHILD_BULLET_RE = /^\s{2,}-\s+(.*)$/;
const CONTINUATION_RE = /^\s{2,}\S/;
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})/;

function matchFenceOpen(line) {
  const match = FENCE_OPEN_RE.exec(line);
  if (!match) return null;
  return { char: match[1][0], length: match[1].length };
}

function isFenceClose(line, fence) {
  const trimmed = line.replace(/^ {0,3}/, '');
  let count = 0;
  while (count < trimmed.length && trimmed[count] === fence.char) count += 1;
  return count >= fence.length && trimmed.slice(count).trim() === '';
}

export function parseSemver(raw) {
  const match = SEMVER_RE.exec(raw);
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    pre: match[4] ?? null,
  };
}

function comparePrerelease(a, b) {
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;

  const aParts = a.split('.');
  const bParts = b.split('.');
  const minLen = Math.min(aParts.length, bParts.length);

  for (let i = 0; i < minLen; i += 1) {
    const aId = aParts[i];
    const bId = bParts[i];
    if (aId === bId) continue;

    const aNum = NUMERIC_ID_RE.test(aId);
    const bNum = NUMERIC_ID_RE.test(bId);
    if (aNum && bNum) return Number(aId) - Number(bId);
    if (aNum) return -1;
    if (bNum) return 1;
    return aId < bId ? -1 : 1;
  }

  return aParts.length - bParts.length;
}

export function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) {
    throw new Error(`Invalid semver comparison: "${a}" vs "${b}".`);
  }
  if (pa.major !== pb.major) return pa.major - pb.major;
  if (pa.minor !== pb.minor) return pa.minor - pb.minor;
  if (pa.patch !== pb.patch) return pa.patch - pb.patch;
  return comparePrerelease(pa.pre, pb.pre);
}

function isValidCalendarDate(dateStr) {
  const match = ISO_DATE_RE.exec(dateStr);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
  );
}

function classifySectionKind(heading, fileLabel, version) {
  const normalized = heading.trim().toLowerCase();
  if (normalized === 'installation') {
    throw new Error(
      `${fileLabel} (v${version}): omit "### Installation" from CHANGELOG.md; it is appended automatically for GitHub Releases.`,
    );
  }
  if (normalized === 'highlights') return 'highlights';
  if (normalized === 'changes') return 'changes';
  if (normalized === 'fixes') return 'fixes';
  if (normalized === 'upgrade notes') return 'upgradeNotes';
  return 'other';
}

function parseSectionBody(lines) {
  const items = [];
  const paragraphs = [];
  let paragraphLines = [];
  let lastTarget = null;
  let activeFence = null;

  const flushParagraph = () => {
    if (paragraphLines.length > 0) {
      paragraphs.push(paragraphLines.join(' '));
      paragraphLines = [];
    }
  };

  for (const line of lines) {
    if (activeFence) {
      lastTarget = null;
      paragraphLines.push(line.trim());
      if (isFenceClose(line, activeFence)) {
        activeFence = null;
      }
      continue;
    }

    const fence = matchFenceOpen(line);
    if (fence) {
      lastTarget = null;
      activeFence = fence;
      paragraphLines.push(line.trim());
      continue;
    }

    if (line.trim() === '') {
      flushParagraph();
      lastTarget = null;
      continue;
    }

    const childMatch = CHILD_BULLET_RE.exec(line);
    if (childMatch) {
      flushParagraph();
      const childText = childMatch[1].trim();
      const currentItem = items.at(-1);
      if (currentItem) {
        currentItem.children.push(childText);
        lastTarget = 'child';
      } else {
        items.push({ text: childText, children: [] });
        lastTarget = 'item';
      }
      continue;
    }

    const topMatch = TOP_BULLET_RE.exec(line);
    if (topMatch) {
      flushParagraph();
      items.push({ text: topMatch[1].trim(), children: [] });
      lastTarget = 'item';
      continue;
    }

    if (CONTINUATION_RE.test(line) && lastTarget !== null) {
      const currentItem = items.at(-1);
      if (lastTarget === 'child' && currentItem && currentItem.children.length > 0) {
        currentItem.children[currentItem.children.length - 1] += ` ${line.trim()}`;
        continue;
      }
      if (lastTarget === 'item' && currentItem) {
        currentItem.text += ` ${line.trim()}`;
        continue;
      }
    }

    lastTarget = null;
    paragraphLines.push(line.trim());
  }

  flushParagraph();
  return { items, paragraphs };
}

function parseEntryBody(rawBody, { fileLabel, version }) {
  const lines = rawBody.split('\n');
  const summaryLines = [];
  const rawSections = [];
  let currentSection = null;
  let activeFence = null;

  for (const line of lines) {
    if (activeFence) {
      if (isFenceClose(line, activeFence)) {
        activeFence = null;
      }
    } else {
      const fence = matchFenceOpen(line);
      if (fence) {
        activeFence = fence;
      } else {
        const subMatch = SUBSECTION_HEADING_RE.exec(line);
        if (subMatch) {
          const heading = subMatch[1];
          const kind = classifySectionKind(heading, fileLabel, version);
          currentSection = { heading, kind, lines: [] };
          rawSections.push(currentSection);
          continue;
        }
      }
    }

    if (currentSection) {
      currentSection.lines.push(line);
    } else if (line.trim() !== '') {
      summaryLines.push(line.trim());
    }
  }

  const summary = summaryLines.join(' ').trim();
  if (!summary) {
    throw new Error(`${fileLabel} (v${version}): missing opening summary paragraph.`);
  }

  const sections = rawSections.map((sec) => {
    const { items, paragraphs } = parseSectionBody(sec.lines);
    if (sec.kind === 'highlights' && paragraphs.length > 0) {
      throw new Error(
        `${fileLabel} (v${version}): "### Highlights" only supports bullet items; move prose paragraphs to the opening summary or convert them to bullets.`,
      );
    }
    return {
      heading: sec.heading,
      kind: sec.kind,
      items,
      paragraphs,
    };
  });

  return { summary, sections };
}

function trimBlankEdgeLines(lines) {
  let start = 0;
  let end = lines.length;
  while (start < end && lines[start].trim() === '') start += 1;
  while (end > start && lines[end - 1].trim() === '') end -= 1;
  return lines.slice(start, end).join('\n');
}

export function parseChangelog(markdown, { pluginName = '', filePath = 'CHANGELOG.md' } = {}) {
  if (typeof markdown !== 'string') {
    throw new Error(`${filePath}: expected markdown string.`);
  }

  const normalized = markdown.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');

  const headings = [];
  let activeFence = null;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (activeFence) {
      if (isFenceClose(line, activeFence)) {
        activeFence = null;
      }
      continue;
    }
    const fence = matchFenceOpen(line);
    if (fence) {
      activeFence = fence;
      continue;
    }
    if (!line.startsWith('## ')) continue;

    const match = CHANGELOG_HEADING_RE.exec(line);
    if (!match) {
      throw new Error(
        `${filePath}:${i + 1}: malformed release heading "${line}". Expected "## vX.Y.Z - YYYY-MM-DD".`,
      );
    }
    headings.push({
      lineIndex: i,
      version: match[1],
      date: match[2],
      tagOverride: match[3] ?? null,
    });
  }

  if (headings.length === 0) {
    throw new Error(`${filePath}: contains no release entries.`);
  }

  const seenVersions = new Set();
  const entries = [];

  for (let i = 0; i < headings.length; i += 1) {
    const header = headings[i];
    const parsedVersion = parseSemver(header.version);
    if (!parsedVersion) {
      throw new Error(`${filePath}:${header.lineIndex + 1}: invalid semver "${header.version}".`);
    }

    if (!isValidCalendarDate(header.date)) {
      throw new Error(
        `${filePath}:${header.lineIndex + 1}: invalid calendar date "${header.date}" for v${header.version}.`,
      );
    }

    if (seenVersions.has(header.version)) {
      throw new Error(
        `${filePath}:${header.lineIndex + 1}: duplicate changelog version "v${header.version}".`,
      );
    }
    seenVersions.add(header.version);

    if (entries.length > 0) {
      const prev = entries.at(-1);
      if (compareSemver(prev.version, header.version) <= 0) {
        throw new Error(
          `${filePath}:${header.lineIndex + 1}: versions must be in strictly descending semver order (v${header.version} after v${prev.version}).`,
        );
      }
    }

    const bodyStart = header.lineIndex + 1;
    const bodyEnd = i + 1 < headings.length ? headings[i + 1].lineIndex : lines.length;
    const rawBody = trimBlankEdgeLines(lines.slice(bodyStart, bodyEnd));
    const { summary, sections } = parseEntryBody(rawBody, {
      fileLabel: filePath,
      version: header.version,
    });

    entries.push({
      version: header.version,
      major: parsedVersion.major,
      minor: parsedVersion.minor,
      patch: parsedVersion.patch,
      isPrerelease: parsedVersion.pre !== null,
      date: header.date,
      tag: header.tagOverride ?? `${pluginName}-v${header.version}`,
      rawBody,
      summary,
      sections,
    });
  }

  return { pluginName, entries };
}

export function findChangelogEntry(changelog, version) {
  const normalized = String(version ?? '').replace(/^v/, '');
  return changelog.entries.find((entry) => entry.version === normalized);
}

export function validateReleaseChangelogEntry(changelogPath, { pluginName, version }) {
  if (!fs.existsSync(changelogPath)) {
    throw new Error(
      `Missing ${changelogPath}. Add a "## v${String(version).replace(/^v/, '')} - YYYY-MM-DD" entry before releasing ${pluginName}.`,
    );
  }

  const markdown = fs.readFileSync(changelogPath, 'utf8');
  const changelog = parseChangelog(markdown, { pluginName, filePath: changelogPath });
  const entry = findChangelogEntry(changelog, version);
  if (!entry) {
    const normalizedVersion = String(version).replace(/^v/, '');
    throw new Error(
      `${changelogPath} is missing release entry "## v${normalizedVersion} - YYYY-MM-DD" for ${pluginName}.`,
    );
  }
  return entry;
}

export function formatGitHubReleaseBody(entry, { pluginName }) {
  return [
    entry.rawBody,
    '',
    '### Installation',
    '',
    `Install or update via the marketplace catalog (\`marketplace.json\`), or download and unpack \`${pluginName}-v${entry.version}.zip\` from the release assets below:`,
    '',
    '```bash',
    `agy plugin install ./${pluginName}`,
    '```',
    '',
    'Verify archive integrity against `SHA256SUMS.txt`.',
    '',
  ].join('\n');
}

function normalizeRelPath(rawPath) {
  return rawPath.replace(/\\/g, '/').replace(/^\.\//, '');
}

export function getUnexpectedDirtyPaths(porcelainZOutput, allowedRelPaths = []) {
  const allowedSet = new Set(allowedRelPaths.map(normalizeRelPath));
  const matchedSet = new Set();
  const unexpectedSet = new Set();

  const record = (rawPath) => {
    const normalized = normalizeRelPath(rawPath);
    if (!normalized) return;
    if (allowedSet.has(normalized)) {
      matchedSet.add(normalized);
    } else {
      unexpectedSet.add(normalized);
    }
  };

  const tokens = porcelainZOutput.split('\0');
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (!token) continue;
    const status = token.slice(0, 2);
    const filePath = token.slice(3);
    record(filePath);
    if (status[0] === 'R' || status[0] === 'C' || status[1] === 'R' || status[1] === 'C') {
      i += 1;
      if (i < tokens.length && tokens[i]) {
        record(tokens[i]);
      }
    }
  }

  return {
    unexpected: [...unexpectedSet],
    matchedAllowed: [...matchedSet],
  };
}
