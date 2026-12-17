import { spawnSync } from "node:child_process";

/**
 * Native Windows folder picker (no terminal, no typing paths).
 *
 * Shows the standard Windows "Browse For Folder" dialog via PowerShell's
 * WinForms FolderBrowserDialog and returns the chosen path. Returns null
 * when the user cancels, when PowerShell is unavailable, or on non-Windows
 * platforms (the UI then falls back to a paste-the-path box).
 *
 * PowerShell must run in STA mode (-STA) for WinForms dialogs to work.
 */
export const FOLDER_PICKER_SCRIPT = [
  "Add-Type -AssemblyName System.Windows.Forms",
  "$fb = New-Object System.Windows.Forms.FolderBrowserDialog",
  "$fb.Description = 'Choose your project folder'",
  "$fb.ShowNewFolderButton = $true",
  "if ($fb.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Out.Write($fb.SelectedPath) }",
].join("\n");

/** Extract the picked folder path from picker stdout (last non-empty line). */
export function parsePickerOutput(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const lines = raw
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  return lines.length ? lines[lines.length - 1] : null;
}

export function pickFolderDialog(): string | null {
  if (process.platform !== "win32") return null;
  try {
    const res = spawnSync(
      "powershell.exe",
      ["-NoProfile", "-STA", "-ExecutionPolicy", "Bypass", "-Command", FOLDER_PICKER_SCRIPT],
      { encoding: "utf-8" }
    );
    if (res.error || res.status !== 0) return null;
    return parsePickerOutput(res.stdout);
  } catch {
    return null;
  }
}
