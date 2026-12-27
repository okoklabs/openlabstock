import type { labelContent } from './label-template.mjs';

export type MaterialLabelSize = { key: string; width: number; height: number; padding: number; gap: number; titleSize: number; brandSize: number; metaSize: number; idSize: number };

function shortMaterialId(id: string) {
  return `${id.slice(0, 8)}…${id.slice(-6)}`;
}

function loadCanvasImage(source: string) {
  return new Promise<HTMLImageElement>((resolve, reject) => {
    const image = new Image();
    image.addEventListener('load', () => resolve(image), { once: true });
    image.addEventListener('error', () => reject(new Error('标签图片生成失败')), { once: true });
    image.src = source;
  });
}

function wrapCanvasText(context: CanvasRenderingContext2D, text: string, maxWidth: number) {
  const lines: string[] = [];
  let line = '';
  for (const character of Array.from(text.trim())) {
    const candidate = line + character;
    if (line && context.measureText(candidate).width > maxWidth) {
      lines.push(line);
      line = character;
    } else {
      line = candidate;
    }
  }
  if (line) lines.push(line);
  return lines.length ? lines : ['-'];
}

function ellipsizeCanvasLine(context: CanvasRenderingContext2D, text: string, maxWidth: number) {
  let value = text;
  while (value && context.measureText(`${value}…`).width > maxWidth) value = value.slice(0, -1);
  return `${value}…`;
}

function drawCanvasLines(context: CanvasRenderingContext2D, text: string, x: number, y: number, maxWidth: number, fontSize: number, maxLines: number, color: string, weight = 400) {
  context.font = `${weight} ${fontSize}px Inter, "Microsoft YaHei", sans-serif`;
  context.fillStyle = color;
  context.textBaseline = 'top';
  const allLines = wrapCanvasText(context, text, maxWidth);
  const lines = allLines.slice(0, maxLines);
  if (allLines.length > maxLines) lines[maxLines - 1] = ellipsizeCanvasLine(context, lines[maxLines - 1], maxWidth);
  const lineHeight = fontSize * 1.22;
  lines.forEach((line, index) => context.fillText(line, x, y + index * lineHeight, maxWidth));
  return y + lines.length * lineHeight;
}

export async function renderLabel(size: MaterialLabelSize, qrDataUrl: string, content: ReturnType<typeof labelContent>) {
  if (!qrDataUrl) throw new Error('二维码仍在生成，请稍后重试');
  const pixelsPerMillimeter = 300 / 25.4;
  const px = (millimeters: number) => millimeters * pixelsPerMillimeter;
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(px(size.width));
  canvas.height = Math.round(px(size.height));
  const context = canvas.getContext('2d');
  if (!context) throw new Error('当前浏览器无法生成标签 PNG');
  context.fillStyle = '#ffffff';
  context.fillRect(0, 0, canvas.width, canvas.height);
  const qrImage = await loadCanvasImage(qrDataUrl);
  const padding = px(size.padding);
  const qrSize = canvas.height - padding * 2;
  context.drawImage(qrImage, padding, padding, qrSize, qrSize);
  const textX = padding + qrSize + px(size.gap);
  const textWidth = canvas.width - padding - textX;
  // Budget lines from both ends so even the smallest custom label fits.
  const bottom = canvas.height - padding;
  let footer = bottom;
  if (content.identifier) {
    footer -= px(size.idSize * 1.3);
    context.font = '400 ' + px(size.idSize) + 'px ui-monospace, Consolas, monospace';
    context.fillStyle = '#53645c';
    context.textBaseline = 'top';
    context.fillText('ID ' + shortMaterialId(content.identifier), textX, footer, textWidth);
  }
  if (content.instruction) {
    footer -= px(size.metaSize * 1.5);
    drawCanvasLines(context, content.instruction, textX, footer, textWidth, px(size.metaSize), 1, '#10251f', 700);
  }

  const gap = px(0.55);
  let cursor = padding;
  if (content.brand) {
    cursor = drawCanvasLines(context, content.brand, textX, cursor, textWidth, px(size.brandSize), 1, '#004b3b', 700) + gap;
  } else if (footer === bottom) {
    cursor += Math.max(0, (footer - cursor - px(size.titleSize * 2.44 + size.metaSize * 2.44) - gap) / 2);
  }
  cursor = drawCanvasLines(context, content.title, textX, cursor, textWidth, px(size.titleSize), 2, '#10251f', 700) + gap;
  if (content.detail) {
    const lines = footer - cursor >= px(size.metaSize * 2.44) ? 2 : 1;
    drawCanvasLines(context, content.detail, textX, cursor, textWidth, px(size.metaSize), lines, '#53645c');
  }
  return canvas.toDataURL('image/png');
}
