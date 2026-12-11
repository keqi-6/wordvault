// 前端下载小工具：Blob + 临时 <a download>，不发请求（数据已在手里）。
// 文件名时间戳用本地时间，便于用户对照「今天导出的那份」。

function pad(n: number): string {
  return String(n).padStart(2, '0');
}

/** 本地时间 20261211-190500 */
export function fileStamp(d = new Date()): string {
  return (
    d.getFullYear() +
    pad(d.getMonth() + 1) +
    pad(d.getDate()) +
    '-' +
    pad(d.getHours()) +
    pad(d.getMinutes()) +
    pad(d.getSeconds())
  );
}

/** 触发浏览器下载；返回文件名。 */
export function downloadBlob(filename: string, content: string, type: string): string {
  const blob = new Blob([content], { type });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  // 给下载留出读取 blob 的时间
  window.setTimeout(() => URL.revokeObjectURL(url), 5000);
  return filename;
}

/** 复制到剪贴板：Clipboard API 失败时退回隐藏 textarea + execCommand。 */
export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    /* 无权限/非安全上下文，走兜底 */
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}
