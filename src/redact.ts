const HF_TOKEN_RE = /hf_[A-Za-z0-9]{10,}/g;
const OR_TOKEN_RE = /sk-or-(?:v1-)?[A-Za-z0-9_-]{8,}/g;
const GH_TOKEN_RE = /\b(gh[pousr]_)[A-Za-z0-9_]{8,}/g;
const GH_PAT_RE = /\bgithub_pat_[A-Za-z0-9_]{10,}/g;

export function redact(
  text: string | null | undefined,
  extraSecrets?: Array<string | null | undefined>
): string {
  if (!text) return "";
  let out = text;
  for (const secret of extraSecrets ?? []) {
    if (secret && secret.length >= 4) {
      out = out.split(secret).join("••••••••");
    }
  }
  out = out.replace(HF_TOKEN_RE, "hf_••••••••");
  out = out.replace(OR_TOKEN_RE, "sk-or-••••••••");
  out = out.replace(GH_TOKEN_RE, "$1••••••••");
  out = out.replace(GH_PAT_RE, "github_pat_••••••••");
  return out;
}
