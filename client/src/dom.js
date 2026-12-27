// Tiny DOM helper (textContent only: user data never becomes HTML).
export function h(tag, props = {}, ...kids) {
  const [name, ...cls] = tag.split('.');
  const el = document.createElement(name || 'div');
  if (cls.length) el.className = cls.join(' ');
  for (const [k, v] of Object.entries(props)) {
    if (v == null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className += ' ' + v;
    else if (k in el && k !== 'list') el[k] = v;
    else el.setAttribute(k, v);
  }
  el.append(...kids.flat(Infinity).filter((k) => k != null && k !== false));
  return el;
}

/** The middle square of a picture file as a PNG of size × size; of an animation the first frame. */
export async function squarePng(file, size) {
  const check = (ok) => { if (!ok) throw new Error('Картинка слишком большая. Уменьшите её и попробуйте ещё раз'); };
  check(file.size < 100e6);
  const refuse = () => { throw new Error('Не удалось открыть картинку. Попробуйте файл PNG или JPG'); };
  const src = URL.createObjectURL(file), img = new Image();
  try {
    // Loading does not unpack the picture yet: its size is known before it can fill the memory.
    await new Promise((ok, no) => { img.onload = ok; img.onerror = no; img.src = src; }).catch(refuse);
    check(img.naturalWidth * img.naturalHeight <= 100e6);
    // Off the main thread, and it refuses a cut-off file, which the element would draw in part. SVG works only through the element.
    const pic = file.type === 'image/svg+xml' ? img : await createImageBitmap(file).catch(refuse);
    const w = pic.width, t = pic.height, side = Math.min(w, t), out = new OffscreenCanvas(size, size), c = out.getContext('2d');
    c.imageSmoothingQuality = 'high';
    c.drawImage(pic, (w - side) / 2, (t - side) / 2, side, side, 0, 0, size, size);
    pic.close?.();
    return await out.convertToBlob({ type: 'image/png' });
  } finally {
    URL.revokeObjectURL(src);
  }
}
