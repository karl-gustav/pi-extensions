import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

function remainingPercent(window) {
  const value = Number.isFinite(window.remaining_percent) ? window.remaining_percent
    : Number.isFinite(window.used_percent) ? 100 - window.used_percent : NaN;
  return Number.isFinite(value)
    ? `${Number(Math.max(0, Math.min(100, value)).toFixed(1))}%` : "unknown";
}

function windowDuration(window) {
  const seconds = window.limit_window_seconds;
  const unit = [[86400, "d"], [3600, "h"], [60, "m"], [1, "s"]]
    .find(([size]) => seconds >= size);
  return unit ? `${Number((seconds / unit[0]).toFixed(1))}${unit[1]}` : "";
}

function formatWindow(name, window) {
  const duration = windowDuration(window);
  const reset = new Date(window.reset_at > 0 ? window.reset_at * 1000 : NaN);
  const resetText = Number.isNaN(reset.getTime()) ? "" : `; resets ${reset.toISOString()}`;
  return `${name}${duration ? ` (${duration})` : ""}: ${remainingPercent(window)} left${resetText}`;
}

function amount(value) {
  const text = typeof value === "string" ? value.trim()
    : typeof value === "number" ? String(value) : "";
  return text && Number.isFinite(Number(text)) ? text : undefined;
}

function allowanceUnit(allowance) {
  const unit = typeof allowance?.unit === "string" ? allowance.unit.toLowerCase() : "units";
  return unit === "usd" ? "USD" : /^[a-z][a-z_-]{0,23}$/.test(unit) ? unit : "units";
}

function creditBalance(usage) {
  const credits = usage.credits;
  if (credits?.unlimited === true) return "unlimited";
  const allowance = usage.spend_control?.individual_limit;
  const allowanceCredits = /^credits?$/.test(allowanceUnit(allowance)) ? amount(allowance?.remaining) : undefined;
  return amount(credits?.balance) ?? allowanceCredits ?? (credits?.has_credits === false ? "0" : "not reported");
}

export function formatStatus(usage) {
  const allowance = usage.spend_control?.individual_limit;
  const percent = [allowance, usage.rate_limit?.primary_window, usage.rate_limit?.secondary_window]
    .filter(Boolean).map(remainingPercent).find(value => value !== "unknown");
  const parts = [percent ? `${percent} left` : "quota not reported"];
  const used = amount(allowance?.used);
  if (used !== undefined) {
    const unit = allowanceUnit(allowance);
    const credits = /^credits?$/.test(unit);
    parts.push(`${credits ? Math.round(Number(used)) : used} ${credits ? "credits" : unit} used`);
  }
  if (usage.rate_limit?.limit_reached || usage.rate_limit?.allowed === false || usage.spend_control?.reached) {
    parts.push("limit reached");
  }
  return parts.join("·");
}

export function formatUsage(usage) {
  const lines = [`Codex usage (${usage.plan_type ?? "unknown plan"})`];
  const quotas = [["Codex", usage.rate_limit], ["Code review", usage.code_review_rate_limit]];
  for (const extra of Array.isArray(usage.additional_rate_limits) ? usage.additional_rate_limits : []) {
    if (extra) quotas.push([extra.limit_name ?? extra.metered_feature ?? "Additional quota", extra.rate_limit]);
  }
  for (const [name, limits] of quotas) {
    if (limits?.limit_reached || limits?.allowed === false) lines.push(`${name}: limit reached`);
    for (const period of ["primary", "secondary"]) {
      const window = limits?.[`${period}_window`];
      if (window) lines.push(formatWindow(`${name} ${period}`, window));
    }
  }
  const allowance = usage.spend_control?.individual_limit;
  if (allowance) {
    lines.push(formatWindow("Allowance", allowance));
    const remaining = amount(allowance.remaining);
    if (remaining !== undefined) lines.push(`Allowance remaining: ${remaining} ${allowanceUnit(allowance)}`);
  }
  if (lines.length === 1) lines.push("Quota percentages: not reported");
  const tokens = allowanceUnit(allowance) === "tokens" ? amount(allowance?.remaining) : undefined;
  lines.push(`Credits: ${creditBalance(usage)}`, `Remaining tokens: ${tokens ?? "not reported by OpenAI"}`);
  return lines.join("\n");
}

export async function checkUsage(
  authPath = join(process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent"), "auth.json"),
  request = fetch,
  { signal, resolveToken } = {},
) {
  let credential;
  try {
    credential = JSON.parse(await readFile(authPath, "utf8"))?.["openai-codex"];
  } catch {
    // Parsing errors can contain fragments of a credential; never display them.
    throw new Error("Cannot read Pi auth.json. A valid Codex OAuth login is required.");
  }
  if (credential?.type !== "oauth" || typeof credential.access !== "string" || !credential.access.trim()) {
    throw new Error("Codex OAuth login required. An OpenAI API key cannot report subscription usage.");
  }
  let access = credential.access;
  if (credential.expires <= Date.now() && resolveToken) {
    try {
      signal?.throwIfAborted();
      access = await resolveToken();
      if (typeof access !== "string" || !access.trim()) throw new Error();
    } catch {
      throw new Error("Pi could not renew the Codex OAuth login automatically.");
    }
  }
  const headers = { Authorization: `Bearer ${access}`, Accept: "application/json", "User-Agent": "pi-usage-status" };
  if (typeof credential.accountId === "string" && credential.accountId) {
    headers["ChatGPT-Account-Id"] = credential.accountId;
  }
  let response;
  try {
    const timeout = AbortSignal.timeout(15_000);
    response = await request("https://chatgpt.com/backend-api/wham/usage", {
      headers,
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      redirect: "error",
    });
  } catch {
    throw new Error("Cannot reach ChatGPT usage API. Check network access and TLS certificates.");
  }
  if (response.status === 401) throw new Error("Codex OAuth login was rejected (HTTP 401).");
  if (!response.ok) throw new Error(`ChatGPT usage API returned HTTP ${response.status}.`);
  let usage;
  try {
    usage = await response.json();
    if (!usage || typeof usage !== "object" || Array.isArray(usage)) throw new Error();
  } catch {
    throw new Error("ChatGPT usage API returned an invalid or unreadable response.");
  }
  return { report: formatUsage(usage), status: formatStatus(usage) };
}

/** @param {import("@earendil-works/pi-coding-agent").ExtensionAPI} pi */
export default function usageExtension(pi) {
  let timer;
  let activeRequest;
  let lastStatus;

  function stop() {
    clearInterval(timer);
    timer = undefined;
    activeRequest?.abort();
    activeRequest = undefined;
  }

  async function refresh(ctx) {
    if (activeRequest) return;
    const controller = new AbortController();
    activeRequest = controller;
    try {
      const { status } = await checkUsage(undefined, fetch, {
        signal: controller.signal,
        resolveToken: async () => (await ctx.modelRegistry?.getProviderAuth?.("openai-codex"))?.auth?.apiKey,
      });
      if (controller.signal.aborted) return;
      lastStatus = status;
      ctx.ui.setStatus("usage", ctx.ui.theme.fg("accent", status));
    } catch {
      if (!controller.signal.aborted) {
        const status = lastStatus ? `${lastStatus} · stale (retrying)` : "codex usage unavailable (retrying)";
        ctx.ui.setStatus("usage", ctx.ui.theme.fg("accent", status));
      }
    } finally {
      if (activeRequest === controller) activeRequest = undefined;
    }
  }

  pi.on("session_start", (_event, ctx) => {
    stop();
    lastStatus = undefined;
    if (ctx.mode !== "tui") return;
    ctx.ui.setStatus("usage", ctx.ui.theme.fg("accent", "codex checking usage…"));
    timer = setInterval(() => refresh(ctx), 60_000);
    timer.unref?.();
    return refresh(ctx);
  });
  pi.on("session_shutdown", stop);
}
