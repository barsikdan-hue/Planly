export const EXTENSIONS = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'video/mp4': 'mp4',
  'video/webm': 'webm',
} as const;

export function mediaFileProblem(file: Pick<File, 'type' | 'size'>) {
  if (!file.size) return { reason:'Media file is empty', message:'Файл пуст. Выбери другой файл.' };
  if (file.size > 20 * 1024 * 1024) return { reason:'Media file exceeds 20 MiB', message:'Выбери файл размером до 20 МБ.' };
  if (!Object.hasOwn(EXTENSIONS, file.type)) return { reason:'Unsupported media type', message:'Поддерживаются JPG, PNG, WebP, MP4 и WebM.' };
  return null;
}
