// What the page may ask of the device it runs on.

// A television plays one video at a time, has a graphics chip no 4K shader fits in, and a
// browser whose sound cannot be routed through Web Audio. It says so in its user agent. The
// model year says nothing of the browser: LG has updated its sets since 2022.
// `localStorage.movieTv` ('on' or 'off') corrects a wrong guess.
export function isTv(nav = globalThis.navigator) {
  let forced = null;
  try { forced = localStorage.movieTv; } catch { }
  return forced === 'on' || (forced !== 'off' && /Web0S|Tizen|Smart-?TV/i.test(nav?.userAgent ?? ''));
}

// decodingInfo takes one codec per track, and refuses the whole question otherwise. A
// manifest names the sound after the picture.
export const videoCodec = codecs => codecs?.split(',')[0].trim() || undefined;
