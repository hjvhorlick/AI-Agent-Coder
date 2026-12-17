import assert from "node:assert/strict";
import { test } from "node:test";
import { FOLDER_PICKER_SCRIPT, parsePickerOutput, pickFolderDialog } from "../src/folderPicker.js";

test("parsePickerOutput extracts the picked path", () => {
  assert.equal(parsePickerOutput("C:\\Users\\me\\my-app\r\n"), "C:\\Users\\me\\my-app");
  assert.equal(parsePickerOutput("noise line\nD:\\work\\proj\n"), "D:\\work\\proj");
});

test("parsePickerOutput returns null for empty/cancelled output", () => {
  assert.equal(parsePickerOutput(""), null);
  assert.equal(parsePickerOutput("   \r\n  "), null);
  assert.equal(parsePickerOutput(null), null);
  assert.equal(parsePickerOutput(undefined), null);
});

test("picker script opens the Windows FolderBrowserDialog", () => {
  assert.match(FOLDER_PICKER_SCRIPT, /FolderBrowserDialog/);
  assert.match(FOLDER_PICKER_SCRIPT, /ShowDialog/);
});

test(
  "folder dialog is unavailable off Windows (UI falls back to paste-path)",
  { skip: process.platform === "win32" },
  () => {
    assert.equal(pickFolderDialog(), null);
  }
);
