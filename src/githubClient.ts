import { HFError, normalizeTokenInput } from "./hfClient.js";

export const GITHUB_API_BASE = "https://api.github.com";

export interface GitHubValidationResult {
  login: string;
  name: string;
  warning?: string;
}

export class GitHubClient {
  protected readonly timeoutMs: number;
  protected readonly base: string;

  constructor(timeoutSec = 20, apiBase = GITHUB_API_BASE) {
    this.timeoutMs = timeoutSec * 1000;
    this.base = apiBase.replace(/\/+$/, "");
  }

  private headers(token: string): Record<string, string> {
    return {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "User-Agent": "AI-Coding-Assistant/1.0",
      "X-GitHub-Api-Version": "2022-11-28",
    };
  }

  private async probeRepoScopedPat(token: string): Promise<boolean> {
    for (const ep of ["/user/repos?per_page=1", "/rate_limit"]) {
      try {
        const resp = await fetch(`${this.base}${ep}`, {
          method: "GET",
          headers: this.headers(token),
          signal: AbortSignal.timeout(Math.min(this.timeoutMs, 10_000)),
        });
        if (resp.ok) return true;
      } catch {
        // try next endpoint
      }
    }
    return false;
  }

  async validateToken(rawToken: string): Promise<GitHubValidationResult> {
    const token = normalizeTokenInput(rawToken);
    if (!token) {
      throw new HFError("Paste your GitHub token first.", 400);
    }
    if (/^https?:\/\//i.test(token)) {
      throw new HFError(
        "That looks like a URL rather than a GitHub token. Create a token at github.com/settings/tokens and paste the ghp_... or github_pat_... value here.",
        401
      );
    }
    if (token.startsWith("hf_")) {
      throw new HFError(
        "That looks like a Hugging Face token (hf_...) — paste it in the Hugging Face token box instead.",
        401
      );
    }
    if (token.startsWith("sk-or-")) {
      throw new HFError(
        "That looks like an OpenRouter key (sk-or-...) — paste it in the OpenRouter API key box instead.",
        401
      );
    }

    let resp: Response;
    try {
      resp = await fetch(`${this.base}/user`, {
        method: "GET",
        headers: this.headers(token),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      const name = err instanceof Error ? err.name : "NetworkError";
      throw new HFError(
        `Could not reach GitHub (${name}). Check your internet connection and try again.`
      );
    }

    if (resp.status === 401) {
      throw new HFError(
        "GitHub rejected that token (401). Copy the full ghp_... or github_pat_... value from github.com/settings/tokens and check that it has not expired.",
        401
      );
    }

    if (resp.status === 403) {
      if (token.startsWith("github_pat_") && (await this.probeRepoScopedPat(token))) {
        return {
          login: "your GitHub account",
          name: "your GitHub account",
        };
      }
      throw new HFError(
        "GitHub denied access for that token (403). Make sure repository permissions (Contents: Read-only, or the 'repo' scope) are enabled.",
        403
      );
    }

    if (!resp.ok) {
      throw new HFError(`GitHub verification failed (${resp.status}).`, resp.status);
    }

    let payload: unknown;
    try {
      payload = await resp.json();
    } catch {
      throw new HFError("GitHub returned an unreadable response.");
    }

    const rec = payload && typeof payload === "object" ? (payload as Record<string, unknown>) : {};
    const login = String(rec.login || "your GitHub account");
    const name = String(rec.name || login);

    let warning: string | undefined;
    const rawScopes = resp.headers.get("x-oauth-scopes");
    if (rawScopes !== null) {
      const scopes = rawScopes
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      if (!scopes.includes("repo")) {
        warning = `Connected to @${login}, but this classic token is missing the 'repo' scope — private repositories can't be imported unless 'repo' is checked.`;
      }
    }

    return warning ? { login, name, warning } : { login, name };
  }
}
