import fs from "node:fs";
import path from "node:path";

function clearReadOnlyAttributes(targetPath) {
  let stat;
  try {
    stat = fs.lstatSync(targetPath);
  } catch {
    return;
  }
  if (stat.isSymbolicLink()) return;
  if (stat.isDirectory()) {
    let entries = [];
    try {
      entries = fs.readdirSync(targetPath);
    } catch {
      return;
    }
    for (const entry of entries) {
      clearReadOnlyAttributes(path.join(targetPath, entry));
    }
  }
  try {
    fs.chmodSync(targetPath, stat.mode | 0o200);
  } catch {
    // Ignore chmod failures on special handles; rmSync retry handles release.
  }
}

/**
 * Windows-safe recursive temporary directory cleanup.
 * Retries transient EPERM / EBUSY / ENOTEMPTY errors caused by antivirus
 * scanning, read-only `.git` packfiles, or recently exited child processes.
 */
export function rmTempDirSync(dirPath) {
  if (!dirPath) return;
  const opts = { recursive: true, force: true, maxRetries: 20, retryDelay: 80 };
  try {
    fs.rmSync(dirPath, opts);
  } catch (err) {
    if (
      process.platform === "win32" &&
      err &&
      (err.code === "EPERM" || err.code === "EBUSY" || err.code === "ENOTEMPTY")
    ) {
      clearReadOnlyAttributes(dirPath);
      fs.rmSync(dirPath, { recursive: true, force: true, maxRetries: 25, retryDelay: 120 });
      return;
    }
    throw err;
  }
}
