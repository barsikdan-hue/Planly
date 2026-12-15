export const EXTENSIONS = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'video/mp4': 'mp4',
  'video/webm': 'webm',
} as const;

// Some Windows browsers omit the MIME type. This is only a hint for the
// multipart header. The server independently verifies the signature and size.
export function withUploadType(file: File): File {
  if (file.type) return file;
  const extension = file.name.match(/\.([a-z0-9]+)$/i)?.[1]?.toLowerCase();
  const type = Object.entries(EXTENSIONS).find(([, ext]) =>
    ext === extension || (ext === 'jpg' && extension === 'jpeg'))?.[0];
  return type ? new File([file], file.name, {type, lastModified:file.lastModified}) : file;
}

export function mediaFileProblem(file: Pick<File, 'type' | 'size'>) {
  if (!file.size) return { reason:'Media file is empty', message:'Файл пуст. Выбери другой файл.' };
  if (file.size > 20 * 1024 * 1024) return { reason:'Media file exceeds 20 MiB', message:'Выбери файл размером до 20 МБ.' };
  if (!Object.hasOwn(EXTENSIONS, file.type)) return { reason:'Unsupported media type', message:'Поддерживаются JPG, PNG, WebP, MP4 и WebM.' };
  return null;
}
