/**
 * 什么时候「一段内容本身就是一张图/一段视频」——两条入口的共用规则。
 *
 * 公网 URL 与本地文件是两种上传协议（URL 转存 vs 分片上传），但**认不认得出来**是
 * 同一个问题，所以规则住在一起：`bareImageUrl` 认公网 URL，`localMediaInText` 认
 * 本地路径（由调用方注入存在性检查——本模块是纯函数层，不做 IO）。
 *
 * 从 `rich-send.ts` 拆出：那边是官方 payload 的构造，这里是「什么该走媒体通道」的
 * 判断，两者的变化原因不同。
 */

/**
 * 按扩展名认媒体类型。语音只列平台当语音收的容器（silk；ogg/opus 在实践中也被
 * 转码接受，与 `noa send --voice` 同一判断）。mp3/wav 是**音频但不是语音气泡**：
 * 平台会拒，所以它们走文件（4）——Fish Audio 的输出就是这两种之一，当文件发至少
 * 收得到，当语音发只会失败。
 */
const MEDIA_BY_EXT: readonly { pattern: RegExp; fileType: 1 | 2 | 3 }[] = [
  { pattern: /\.(?:png|jpe?g|gif|webp|bmp)$/iu, fileType: 1 },
  { pattern: /\.mp4$/iu, fileType: 2 },
  { pattern: /\.(?:silk|ogg|opus)$/iu, fileType: 3 },
];

/** 绝对路径样子的媒体 token（Windows 盘符或 POSIX 根，到扩展名为止）。 */
const MEDIA_PATH_TOKEN = /(?:[A-Za-z]:[\\/]|\/)[^\s`"'<>|*?]+?\.(?:png|jpe?g|gif|webp|bmp|mp4|silk|ogg|opus|mp3|wav|m2a|m4a|flac)/giu;

/** 一行就是一张图片（协议 http(s)、扩展名可识别）：发图片本体而不是一个链接。 */
export function bareImageUrl(content: string): { fileType: 1 | 2 | 3 | 4; url: string } | undefined {
  const trimmed = content.trim();
  const match = /^https?:\/\/\S+\.(?:png|jpe?g|gif|webp)$/iu.exec(trimmed);
  return match === null ? undefined : { fileType: 1, url: trimmed };
}

/** 一个路径的媒体类型：图片/视频/语音按扩展名，其余（含 mp3/wav）一律按文件（4）发。 */
export function mediaTypeOf(filePath: string): 1 | 2 | 3 | 4 {
  return MEDIA_BY_EXT.find((entry) => entry.pattern.test(filePath))?.fileType ?? 4;
}

/**
 * 回复里出现的**真实存在的本地媒体路径**：发文件本体，而不是只发一串路径。
 *
 * agent 说「截图在 /tmp/a.png」时，读者要的是那张图，不是那个路径；路径夹在解释文字
 * 里也算。`exists` 由调用方注入。token 列表里认得出、但不是图片/视频/语音的（mp3、
 * wav、flac…）按文件发：能播放的附件好过一串对方打不开的服务器路径。
 */
export function localMediaInText(
  content: string,
  exists: (candidate: string) => boolean,
): { fileType: 1 | 2 | 3 | 4; path: string } | undefined {
  for (const match of content.matchAll(MEDIA_PATH_TOKEN)) {
    const candidate = match[0];
    const fileType = MEDIA_BY_EXT.find((entry) => entry.pattern.test(candidate))?.fileType ?? 4;
    if (exists(candidate)) return { fileType, path: candidate };
  }
  return undefined;
}
