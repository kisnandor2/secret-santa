// Photo gifts are shrunk and re-encoded in the browser before upload — see plan-impl.md §8.8
const MAX_SIDE = 1600;
const QUALITY = 0.86;

/**
 * Turns a chosen file into a JPEG of at most 1600 px on its longer side. Drawing it onto a canvas applies
 * the camera's rotation and leaves its metadata (location, device, dates) behind; the server strips again.
 * Throws an Error with a message fit for the page.
 */
export async function preparePhoto(file) {
  if (!file || !String(file.type).startsWith('image/')) throw new Error('Choose a photo: PNG, JPEG or WebP.');
  let bitmap;
  try {
    bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
  } catch {
    throw new Error('That photo could not be read. Try a PNG or JPEG.');
  }
  const scale = Math.min(1, MAX_SIDE / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(bitmap.width * scale));
  canvas.height = Math.max(1, Math.round(bitmap.height * scale));
  canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', QUALITY));
  if (!blob) throw new Error('That photo could not be prepared. Try another one.');
  return blob;
}
