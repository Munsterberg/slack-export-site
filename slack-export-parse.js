// Parse a Slack workspace export (ZIP contents, or loose JSON files) into channels.
// Slack's export is JSON: users.json, channels.json, and one folder of dated
// message files per conversation. This module is shared by the page and the tests.

const SIDE_FILES = new Set([
  "integration_logs.json",
  "canvases.json",
  "lists.json",
  "huddle_transcripts.json",
  "file_conversations.json",
]);

const DATE_FILE = /^\d{4}-\d{2}-\d{2}\.json$/i;
const MAX_TEXT = 300_000_000;
const KIND_ORDER = { channel: 0, private: 1, group_dm: 2, dm: 3, messages: 4 };

export function parseSlackExport(input) {
  const warnings = [];
  if (!Array.isArray(input) || input.length === 0) {
    return fail("No files to read.", warnings);
  }

  const files = stripCommonRoot(
    input
      .map((file) => ({
        path: normalizePath(file && file.path),
        text: file && file.text,
      }))
      .filter((file) => file.path && !isJunk(file.path) && file.path.toLowerCase().endsWith(".json"))
  );

  if (files.length === 0) {
    return fail(
      "No JSON files found. Drop a Slack export ZIP, or the channel JSON files inside it.",
      warnings
    );
  }

  const users = new Map();
  const publicChannels = new Map();
  const privateChannels = new Map();
  const channelsById = new Map();
  const dms = new Map();
  const mpimsByName = new Map();
  const mpimsById = new Map();
  const buckets = new Map();
  const skipped = [];

  for (const file of files) {
    if (typeof file.text !== "string") {
      warnings.push(`Skipped ${file.path}: it wasn't text.`);
      continue;
    }
    if (file.text.length > MAX_TEXT) {
      warnings.push(
        `Skipped ${file.path}: that file is too large to parse in a browser (${Math.round(file.text.length / 1e6)} MB).`
      );
      continue;
    }

    let data;
    try {
      data = JSON.parse(stripBom(file.text));
    } catch {
      warnings.push(`Skipped ${file.path}: the file isn't valid JSON.`);
      continue;
    }

    const base = basename(file.path);
    if ((base === "users.json" || base === "org_users.json") && Array.isArray(data)) {
      addUsers(users, data);
      continue;
    }
    if (base === "channels.json" && Array.isArray(data)) {
      for (const channel of data) addChannel(publicChannels, channelsById, channel, "channel");
      continue;
    }
    if (base === "groups.json" && Array.isArray(data)) {
      for (const channel of data) addChannel(privateChannels, channelsById, channel, "private");
      continue;
    }
    if (base === "dms.json" && Array.isArray(data)) {
      for (const dm of data) {
        if (dm && typeof dm.id === "string") dms.set(dm.id, dm);
      }
      continue;
    }
    if (base === "mpims.json" && Array.isArray(data)) {
      for (const mpim of data) {
        if (!mpim || typeof mpim !== "object") continue;
        if (typeof mpim.name === "string") mpimsByName.set(mpim.name, mpim);
        if (typeof mpim.id === "string") mpimsById.set(mpim.id, mpim);
      }
      continue;
    }

    const messages = messageList(data);
    if (!messages) {
      if (DATE_FILE.test(base)) {
        warnings.push(`Skipped ${file.path}: expected a list of messages.`);
      } else if (!SIDE_FILES.has(base)) {
        skipped.push(file.path);
      }
      continue;
    }

    const folder = channelFolder(file.path, base);
    const bucket = buckets.get(folder) || { folder, messages: [] };
    bucket.messages.push(...messages);
    buckets.set(folder, bucket);
  }

  if (skipped.length) {
    const shown = skipped.slice(0, 3).join(", ");
    const extra = skipped.length > 3 ? ` and ${skipped.length - 3} more` : "";
    warnings.push(
      `Skipped ${skipped.length} file${skipped.length === 1 ? "" : "s"} that aren't channel messages: ${shown}${extra}.`
    );
  }

  if (buckets.size === 0) {
    if (warnings.some((warning) => warning.includes("too large"))) {
      return fail(
        "A file in this export is too large to parse in a browser. Unzip it and drop one channel folder.",
        warnings
      );
    }
    return fail(noMessagesError(users.size), warnings);
  }

  const channels = [];
  for (const bucket of buckets.values()) {
    const pub = publicChannels.get(bucket.folder);
    const priv = privateChannels.get(bucket.folder);
    const dm = dms.get(bucket.folder);
    const mpim = mpimsByName.get(bucket.folder) || mpimsById.get(bucket.folder);
    const meta = pub || priv || null;
    const kind = pub ? "channel" : priv ? "private" : dm ? "dm" : mpim ? "group_dm" : guessKind(bucket.folder);
    const id = (meta && meta.id) || (dm && dm.id) || (mpim && mpim.id) || bucket.folder;
    const name = (meta && meta.name) || (mpim && mpim.name) || bucket.folder;
    const seen = new Set();
    const messages = [];

    for (const raw of bucket.messages) {
      const ts = asTs(raw.ts);
      if (!ts || seen.has(ts)) continue;
      seen.add(ts);
      const who = author(raw, users);
      messages.push({
        ts,
        iso: slackTsToIso(ts),
        user: who.name,
        userId: who.id,
        text: resolveText(rawText(raw), users, channelsById),
        thread_ts: asTs(raw.thread_ts),
        reply_count: asCount(raw.reply_count),
        reactions: asReactions(raw.reactions),
      });
    }

    messages.sort((a, b) => {
      const delta = tsNum(a.ts) - tsNum(b.ts);
      if (delta) return delta;
      return a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0;
    });

    channels.push({
      id,
      key: `${kind}:${id}`,
      name,
      label: labelFor(kind, bucket.folder, meta, dm, mpim, users),
      kind,
      archived: Boolean((meta && meta.is_archived) || (mpim && mpim.is_archived)),
      messages,
    });
  }

  channels.sort((a, b) => {
    const kind = (KIND_ORDER[a.kind] ?? 9) - (KIND_ORDER[b.kind] ?? 9);
    if (kind) return kind;
    return a.label.localeCompare(b.label, "en", { sensitivity: "base" });
  });

  return { ok: true, channels, warnings, userCount: users.size };
}

export function toCsv(channel) {
  const rows = [["timestamp", "user", "text", "thread_ts", "reply_count"].join(",")];
  for (const message of channel.messages) {
    rows.push(
      [message.iso, message.user, message.text, message.thread_ts, message.reply_count].map(csvCell).join(",")
    );
  }
  return `\uFEFF${rows.join("\r\n")}\r\n`;
}

export function toMarkdown(channel) {
  const lines = [`# ${channel.label}`, "", "Times are UTC.", ""];
  let day = "";
  for (const message of channel.messages) {
    const nextDay = message.iso ? message.iso.slice(0, 10) : "Unknown date";
    const time = message.iso ? message.iso.slice(11, 16) : message.ts;
    if (nextDay !== day) {
      lines.push(`## ${nextDay}`, "");
      day = nextDay;
    }
    const thread = message.thread_ts && message.thread_ts !== message.ts ? " (thread)" : "";
    lines.push(`**${message.user}** ${time}${thread}`);
    lines.push(message.text || "");
    if (message.reply_count && message.reply_count !== "0") {
      lines.push(`*${message.reply_count} ${message.reply_count === "1" ? "reply" : "replies"}*`);
    }
    const reactions = formatReactions(message.reactions);
    if (reactions) lines.push(reactions);
    lines.push("");
  }
  return `${lines.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd()}\n`;
}

export function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export function toHtml(channel, messages, options = {}) {
  const list = Array.isArray(messages) ? messages : (channel && channel.messages) || [];
  const label = (channel && (channel.label || channel.name)) || "channel";
  const title = options.title || `${label} transcript`;
  const note = options.note || "Times are UTC. Open this file in a browser, then print (Ctrl+P or Cmd+P) and choose Save as PDF.";
  const parts = [
    "<!doctype html>",
    '<html lang="en">',
    "<head>",
    '  <meta charset="utf-8">',
    '  <meta name="viewport" content="width=device-width, initial-scale=1">',
    `  <title>${escapeHtml(title)}</title>`,
    "  <style>",
    HTML_CSS,
    "  </style>",
    "</head>",
    "<body>",
    "  <article>",
    `    <h1>${escapeHtml(label)}</h1>`,
    `    <p class="note">${escapeHtml(note)}</p>`,
  ];

  let day = "";
  for (const message of list) {
    const nextDay = message.iso ? message.iso.slice(0, 10) : "Unknown date";
    if (nextDay !== day) {
      if (day) parts.push("    </section>");
      parts.push(`    <section>`, `      <h2>${escapeHtml(nextDay)}</h2>`);
      day = nextDay;
    }
    const reply = message.thread_ts && message.thread_ts !== message.ts;
    const time = message.iso ? message.iso.slice(11, 16) : message.ts || "";
    parts.push(`      <div class="${reply ? "msg is-reply" : "msg"}">`);
    parts.push(
      `        <p class="meta"><strong>${escapeHtml(message.user || "Unknown")}</strong> <time${
        message.iso ? ` datetime="${escapeHtml(message.iso)}"` : ""
      }>${escapeHtml(time)}</time>${reply ? ' <span class="thread">thread</span>' : ""}</p>`
    );
    const text = message.text ? escapeHtml(message.text).replaceAll("\n", "<br>") : '<span class="empty">(no text)</span>';
    parts.push(`        <p class="text">${text}</p>`);
    if (message.reply_count && message.reply_count !== "0") {
      const count = String(message.reply_count);
      parts.push(`        <p class="thread">${escapeHtml(count)} ${count === "1" ? "reply" : "replies"}</p>`);
    }
    const reactions = formatReactions(message.reactions);
    if (reactions) parts.push(`        <p class="reactions">${escapeHtml(reactions)}</p>`);
    parts.push("      </div>");
  }
  if (day) parts.push("    </section>");
  if (!list.length) parts.push('    <p class="empty">No messages in this transcript.</p>');
  parts.push(
    '    <footer>Exported locally in browser with Channel Export Viewer (channelexport.app)</footer>',
    "  </article>",
    "</body>",
    "</html>",
    ""
  );
  return parts.join("\n");
}

export function calendarDate(iso, utc = false) {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  if (utc) return date.toISOString().slice(0, 10);
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export function messageInDateRange(iso, from, to, utc = false) {
  const start = normalizeDateBound(from);
  const end = normalizeDateBound(to);
  if (!start && !end) return true;
  const day = calendarDate(iso, utc);
  if (!day) return false;
  if (start && day < start) return false;
  if (end && day > end) return false;
  return true;
}

export function filterMessages(messages, options = {}) {
  const query = String(options.query || "")
    .trim()
    .toLowerCase();
  const from = options.from || "";
  const to = options.to || "";
  const utc = Boolean(options.utc);
  return (messages || []).filter((message) => {
    if (query) {
      const haystack = message.search || `${message.user}\n${message.text}\n${message.iso}`.toLowerCase();
      if (!haystack.includes(query)) return false;
    }
    return messageInDateRange(message.iso, from, to, utc);
  });
}

export function sampleExportFiles() {
  return SAMPLE_EXPORT.map((file) => ({ path: file.path, text: file.text }));
}

const HTML_CSS = `    :root { color-scheme: light; }
    body { margin: 0; background: #f4f5f9; color: #0f1638; font: 16px/1.5 Georgia, "Times New Roman", serif; }
    article { max-width: 46rem; margin: 0 auto; padding: 2rem 1.25rem 3rem; background: #fff; }
    h1 { margin: 0 0 0.5rem; font: 700 1.75rem/1.2 system-ui, sans-serif; }
    h2 { margin: 1.75rem 0 0.75rem; font: 700 1.05rem/1.3 system-ui, sans-serif; color: #2335d8; }
    .note, .meta, .thread, .reactions, footer, .empty { font-family: system-ui, sans-serif; }
    .note { margin: 0 0 1.25rem; color: #545b78; font-size: 0.9rem; }
    .msg { margin: 0 0 1rem; padding: 0 0 0.85rem; border-bottom: 1px solid #d8dbe7; break-inside: avoid; }
    .msg.is-reply { margin-left: 1rem; padding-left: 0.75rem; border-left: 2px solid #d8dbe7; }
    .meta { margin: 0; font-size: 0.9rem; }
    .meta time { color: #545b78; font-weight: 400; }
    .text { margin: 0.25rem 0 0; white-space: pre-wrap; overflow-wrap: anywhere; }
    .thread, .reactions { margin: 0.3rem 0 0; color: #545b78; font-size: 0.85rem; }
    .empty { color: #545b78; }
    footer { margin-top: 2rem; padding-top: 0.85rem; border-top: 1px solid #d8dbe7; color: #545b78; font-size: 0.8rem; }
    @media print {
      body { background: #fff; }
      article { max-width: none; padding: 0; }
      a { color: inherit; text-decoration: none; }
      .msg { break-inside: avoid; }
    }`;

const SAMPLE_EXPORT = [
  {
    path: "users.json",
    text: JSON.stringify([
      { id: "U101", name: "maya", profile: { display_name: "Maya Chen", real_name: "Maya Chen" } },
      { id: "U102", name: "jordan", profile: { display_name: "Jordan Hale", real_name: "Jordan Hale" } },
      { id: "U103", name: "samira", profile: { display_name: "Samira Okonkwo", real_name: "Samira Okonkwo" } },
      { id: "U104", name: "luis", profile: { display_name: "Luis Ortega", real_name: "Luis Ortega" } },
    ]),
  },
  {
    path: "channels.json",
    text: JSON.stringify([
      { id: "C101", name: "product-launch", members: ["U101", "U102", "U103", "U104"] },
      { id: "C102", name: "support-escalations", members: ["U101", "U103", "U104"] },
    ]),
  },
  {
    path: "product-launch/2024-03-12.json",
    text: JSON.stringify([
      {
        type: "message",
        user: "U101",
        text: "Kickoff for the April launch. <@U102>, can you own the landing page?",
        ts: "1710234000.000100",
      },
      {
        type: "message",
        user: "U102",
        text: "On it. I'll post a draft this afternoon.",
        ts: "1710234720.000200",
      },
      {
        type: "message",
        user: "U103",
        text: "<@U101> the pricing table still says beta. I'll update it.",
        ts: "1710235080.000300",
        reactions: [{ name: "eyes", count: 1, users: ["U101"] }],
      },
      {
        type: "message",
        user: "U102",
        text: "Draft is up: <https://example.com/launch-draft|launch draft>. Feedback welcome.",
        ts: "1710252300.000400",
        thread_ts: "1710252300.000400",
        reply_count: 2,
      },
    ]),
  },
  {
    path: "product-launch/2024-03-13.json",
    text: JSON.stringify([
      {
        type: "message",
        user: "U101",
        text: "Looks good. Can we tighten the headline?",
        ts: "1710324120.000500",
        thread_ts: "1710252300.000400",
      },
      {
        type: "message",
        user: "U102",
        text: "Updated. New headline is in the draft.",
        ts: "1710325200.000600",
        thread_ts: "1710252300.000400",
        reactions: [{ name: "+1", count: 2, users: ["U101", "U103"] }],
      },
    ]),
  },
  {
    path: "product-launch/2024-03-14.json",
    text: JSON.stringify([
      {
        type: "message",
        user: "U104",
        text: "QA notes: checkout works on mobile. One issue with the coupon field.",
        ts: "1710434400.000700",
      },
    ]),
  },
  {
    path: "product-launch/2024-03-18.json",
    text: JSON.stringify([
      {
        type: "message",
        user: "U101",
        text: "Launch is go for Tuesday. Thanks everyone.",
        ts: "1710752400.000800",
        reactions: [{ name: "tada", count: 3, users: ["U102", "U103", "U104"] }],
      },
    ]),
  },
  {
    path: "support-escalations/2024-03-15.json",
    text: JSON.stringify([
      {
        type: "message",
        user: "U104",
        text: "Customer Northwind can't export invoices. Ticket 1842.",
        ts: "1710491400.000900",
      },
      {
        type: "message",
        user: "U103",
        text: "I can reproduce. The CSV is missing tax columns.",
        ts: "1710492240.001000",
      },
      {
        type: "message",
        user: "U101",
        text: "<@U104> please keep them posted. I'll join the call.",
        ts: "1710500700.001100",
      },
    ]),
  },
  {
    path: "support-escalations/2024-03-16.json",
    text: JSON.stringify([
      {
        type: "message",
        user: "U104",
        text: "Workaround shipped. Waiting on confirmation.",
        ts: "1710594600.001200",
        thread_ts: "1710594600.001200",
        reply_count: 1,
      },
      {
        type: "message",
        user: "U103",
        text: "They confirmed. Closing 1842.",
        ts: "1710595320.001300",
        thread_ts: "1710594600.001200",
        reactions: [{ name: "white_check_mark", count: 1, users: ["U104"] }],
      },
    ]),
  },
  {
    path: "support-escalations/2024-03-18.json",
    text: JSON.stringify([
      {
        type: "message",
        user: "U101",
        text: "Adding this to the Friday support review. See <#C101>.",
        ts: "1710753300.001400",
      },
    ]),
  },
];

export function downloadName(channel, ext, filtered) {
  const raw = String((channel && (channel.label || channel.name)) || "channel").replace(/^#/, "");
  const safe = raw
    .normalize("NFKD")
    .replace(/[^\p{L}\p{N}._-]+/gu, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 60);
  return `slack-${safe || "channel"}${filtered ? "-filtered" : ""}.${ext}`;
}

export function slackTsToIso(ts) {
  const n = Number(ts);
  if (!Number.isFinite(n)) return "";
  const date = new Date(Math.round(n * 1000));
  if (Number.isNaN(date.getTime())) return "";
  return date.toISOString();
}

function fail(error, warnings) {
  return { ok: false, error, channels: [], warnings, userCount: 0 };
}

function noMessagesError(userCount) {
  if (userCount) {
    return "Found users.json, but no channel messages. Drop the whole ZIP, or a channel folder of dated JSON files such as 2024-01-15.json.";
  }
  return "No Slack messages were found. Drop the ZIP from Slack's workspace export (workspace settings, then Import/Export), or the channel JSON files inside it.";
}

function normalizePath(path) {
  return String(path || "")
    .replaceAll("\\", "/")
    .replace(/^\.\/+/, "")
    .replace(/^\/+/, "")
    .replace(/\/{2,}/g, "/");
}

function isJunk(path) {
  const lower = path.toLowerCase();
  if (lower.startsWith("__macosx/") || lower.includes("/__macosx/")) return true;
  const base = lower.split("/").pop();
  return base === ".ds_store" || base.startsWith("._");
}

function stripCommonRoot(files) {
  if (files.length < 2) return files;
  const root = files[0].path.split("/")[0];
  if (!root) return files;
  if (files.some((file) => file.path.split("/")[0] !== root)) return files;
  if (files.some((file) => !file.path.includes("/"))) return files;
  return files.map((file) => ({ ...file, path: file.path.slice(root.length + 1) }));
}

function stripBom(text) {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function basename(path) {
  return path.split("/").pop();
}

function channelFolder(path, base) {
  const parts = path.split("/");
  parts.pop();
  if (parts.length) return parts[parts.length - 1];
  if (DATE_FILE.test(base)) return "messages";
  return base.replace(/\.json$/i, "");
}

function addUsers(users, list) {
  for (const user of list) {
    if (!user || typeof user.id !== "string") continue;
    const name = displayName(user);
    if (name) users.set(user.id, name);
  }
}

function displayName(user) {
  const profile = user.profile || {};
  const display = String(profile.display_name || profile.display_name_normalized || "").trim();
  if (display) return display;
  return String(profile.real_name || user.real_name || user.name || user.id || "").trim();
}

function addChannel(byName, byId, channel, kind) {
  if (!channel || typeof channel.name !== "string" || !channel.name) return;
  const meta = {
    id: typeof channel.id === "string" ? channel.id : channel.name,
    name: channel.name,
    kind,
    is_archived: Boolean(channel.is_archived),
    members: Array.isArray(channel.members) ? channel.members : [],
  };
  byName.set(meta.name, meta);
  byId.set(meta.id, meta.name);
}

function messageList(data) {
  const list = Array.isArray(data) ? data : data && typeof data === "object" ? [data] : null;
  if (!list) return null;
  const messages = list.filter(
    (item) => item && typeof item === "object" && item.ts != null && (item.type == null || item.type === "message")
  );
  return messages.length ? messages : null;
}

function guessKind(folder) {
  if (/^mpdm-/i.test(folder)) return "group_dm";
  if (/^D[A-Z0-9]+$/.test(folder)) return "dm";
  return "channel";
}

function labelFor(kind, folder, meta, dm, mpim, users) {
  if (kind === "dm") return memberLabel(dm && dm.members, users) || `DM ${folder}`;
  if (kind === "group_dm") return memberLabel(mpim && mpim.members, users) || (mpim && mpim.name) || folder;
  return `#${(meta && meta.name) || folder}`;
}

function memberLabel(members, users) {
  if (!Array.isArray(members) || members.length === 0) return "";
  return members.map((id) => users.get(id) || id).join(", ");
}

function author(message, users) {
  if (typeof message.user === "string" && users.has(message.user)) {
    return { id: message.user, name: users.get(message.user) };
  }
  if (message.user_profile && typeof message.user_profile === "object") {
    const name = displayName({ profile: message.user_profile, real_name: message.user_profile.real_name });
    if (name) return { id: typeof message.user === "string" ? message.user : "", name };
  }
  if (typeof message.username === "string" && message.username.trim()) {
    return { id: typeof message.user === "string" ? message.user : message.bot_id || "", name: message.username.trim() };
  }
  if (message.bot_profile && typeof message.bot_profile.name === "string" && message.bot_profile.name.trim()) {
    return { id: message.bot_id || "", name: message.bot_profile.name.trim() };
  }
  if (typeof message.user === "string" && message.user) return { id: message.user, name: message.user };
  return { id: "", name: "Unknown" };
}

function rawText(message) {
  if (typeof message.text === "string" && message.text.trim()) return message.text;
  if (Array.isArray(message.files)) {
    const names = message.files.map((file) => file && (file.name || file.title)).filter(Boolean);
    if (names.length) return names.join(", ");
  }
  if (Array.isArray(message.attachments)) {
    const bits = message.attachments
      .map((item) => item && (item.text || item.fallback || item.title))
      .filter(Boolean);
    if (bits.length) return bits.join("\n");
  }
  if (typeof message.subtype === "string" && message.subtype) {
    return `(${message.subtype.replaceAll("_", " ")})`;
  }
  return "";
}

function resolveText(text, users, channelsById) {
  const replaced = text.replace(/<([^<>\n]+)>/g, (full, inner) => replaceToken(full, inner, users, channelsById));
  return replaced.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
}

function replaceToken(full, inner, users, channelsById) {
  if (inner.startsWith("@")) {
    const [id, label] = splitLabel(inner.slice(1));
    const name = users.get(id) || label || id;
    return `@${String(name).replace(/^@/, "")}`;
  }
  if (inner.startsWith("#")) {
    const [id, label] = splitLabel(inner.slice(1));
    const name = channelsById.get(id) || label || id;
    return `#${String(name).replace(/^#/, "")}`;
  }
  if (inner.startsWith("!")) {
    if (inner.startsWith("!subteam^")) {
      const [id, label] = splitLabel(inner.slice("!subteam^".length));
      return `@${String(label || id).replace(/^@/, "")}`;
    }
    return `@${inner.slice(1).split("|")[0]}`;
  }
  if (/^(https?:|mailto:|tel:|ftp:)/i.test(inner)) {
    const [url, label] = splitLabel(inner);
    if (label && label !== url) return `${label} (${url})`;
    return url;
  }
  return full;
}

function splitLabel(body) {
  const index = body.indexOf("|");
  if (index === -1) return [body, ""];
  return [body.slice(0, index), body.slice(index + 1)];
}

function asTs(value) {
  if (typeof value === "string" && value) return value;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return "";
}

function asCount(value) {
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (typeof value === "string" && value.trim()) return value.trim();
  return "";
}

function asReactions(value) {
  if (!Array.isArray(value)) return [];
  const reactions = [];
  for (const item of value) {
    if (!item || typeof item.name !== "string" || !item.name.trim()) continue;
    const named = Number(item.count);
    const count = Number.isFinite(named) && named > 0 ? named : Array.isArray(item.users) ? item.users.length : 1;
    reactions.push({ name: item.name.trim(), count });
  }
  return reactions;
}

function formatReactions(reactions) {
  if (!Array.isArray(reactions) || !reactions.length) return "";
  return reactions.map((item) => `:${item.name}: ${item.count}`).join("  ");
}

function normalizeDateBound(value) {
  const text = String(value || "").trim();
  return /^\d{4}-\d{2}-\d{2}$/.test(text) ? text : "";
}

function tsNum(ts) {
  const n = Number(ts);
  return Number.isFinite(n) ? n : Number.POSITIVE_INFINITY;
}

function csvCell(value) {
  let text = value == null ? "" : String(value);
  // Excel treats a leading = or + as a formula. Mentions start with @, so leave those alone.
  if (/^[=+]/.test(text)) text = `'${text}`;
  if (/[",\r\n]/.test(text)) return `"${text.replaceAll('"', '""')}"`;
  return text;
}
