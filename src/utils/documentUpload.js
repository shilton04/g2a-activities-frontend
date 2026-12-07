// Helpers for the KYC / document uploads in checkout.
//
// The proxy in front of the API caps request bodies (nginx
// `client_max_body_size`; 6 MB on production) and rejects
// anything bigger with a bare `413` before Express ever sees it — which is
// what guests on permit products (Jolly Buoy, Red Skin, Barren) were hitting
// with photos straight off a phone camera. So: re-encode images in the
// browser first, and only refuse a file once compression has had its go.
//
// `VITE_MAX_DOCUMENT_UPLOAD_MB` tracks the proxy's limit, so raising
// `client_max_body_size` later needs an env change, not a code change.

export const UPLOAD_LIMIT_MB =
  Number(import.meta.env.VITE_MAX_DOCUMENT_UPLOAD_MB) || 1;

const UPLOAD_LIMIT_BYTES = UPLOAD_LIMIT_MB * 1024 * 1024;

// Multipart boundaries and the sibling form fields count towards the proxy's
// body limit too, so the file itself has to stay a little under it.
const MULTIPART_OVERHEAD_BYTES = 16 * 1024;

const MAX_FILE_BYTES = UPLOAD_LIMIT_BYTES - MULTIPART_OVERHEAD_BYTES;

// What the compressor aims for — comfortably inside the hard cap so a photo
// that compresses badly still lands under it on the first attempt. Files
// already this small are uploaded untouched.
const COMPRESSION_TARGET_BYTES = Math.round(MAX_FILE_BYTES * 0.7);

// Tried in order, largest/best first: the first result under the target wins,
// so a readable ID scan is preferred over an aggressively squashed one.
// 1600px matches the backend's own DOCUMENT_IMAGE_MAX_DIMENSION.
const MAX_DIMENSIONS = [1600, 1200, 900];
const QUALITIES = [0.8, 0.65, 0.5, 0.4];

// Shown under the upload button so guests know the limit before they pick.
export const uploadHint = () =>
  `JPG, PNG, WEBP or PDF · up to ${UPLOAD_LIMIT_MB} MB. ` +
  `Large photos are compressed automatically.`;

export const formatFileSize = (bytes) => {
  if (!bytes) return "0 KB";

  const mb = bytes / (1024 * 1024);

  if (mb >= 1) return `${mb.toFixed(1)} MB`;

  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
};

const isImage = (file) => String(file.type || "").startsWith("image/");

/*
|--------------------------------------------------------------------------
| Image compression
|--------------------------------------------------------------------------
*/

const loadImage = async (file) => {
  if (typeof createImageBitmap === "function") {
    try {
      return await createImageBitmap(file);
    } catch {
      /*
       * Safari/iOS occasionally refuses a format here that the <img>
       * decoder below still handles — fall through rather than give up.
       */
    }
  }

  const url = URL.createObjectURL(file);

  try {
    return await new Promise((resolve, reject) => {
      const img = new Image();

      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error("Unable to read this image."));
      img.src = url;
    });
  } finally {
    URL.revokeObjectURL(url);
  }
};

const encodeJpeg = (canvas, quality) =>
  new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", quality));

const toJpegFile = (blob, originalName) => {
  const baseName = String(originalName || "document").replace(/\.[^.]+$/, "");

  return new File([blob], `${baseName}.jpg`, {
    type: "image/jpeg",
    lastModified: Date.now(),
  });
};

const compressImage = async (file) => {
  const image = await loadImage(file);

  const width = image.width || image.naturalWidth;
  const height = image.height || image.naturalHeight;

  if (!width || !height) {
    throw new Error("Unable to read this image.");
  }

  let smallest = null;
  let lastWidth = 0;

  for (const maxDimension of MAX_DIMENSIONS) {
    const scale = Math.min(1, maxDimension / Math.max(width, height));

    const canvas = document.createElement("canvas");

    canvas.width = Math.max(1, Math.round(width * scale));
    canvas.height = Math.max(1, Math.round(height * scale));

    /*
     * An image already smaller than the step hits scale 1 every time -
     * no point re-encoding the identical canvas.
     */
    if (canvas.width === lastWidth) continue;

    lastWidth = canvas.width;

    const context = canvas.getContext("2d");

    /*
     * JPEG has no alpha channel, so paint the background white first —
     * otherwise a transparent PNG scan comes out on black.
     */
    context.fillStyle = "#ffffff";
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(image, 0, 0, canvas.width, canvas.height);

    for (const quality of QUALITIES) {
      const blob = await encodeJpeg(canvas, quality);

      if (!blob) continue;

      if (!smallest || blob.size < smallest.size) {
        smallest = blob;
      }

      if (blob.size <= COMPRESSION_TARGET_BYTES) {
        image.close?.();

        return toJpegFile(blob, file.name);
      }
    }
  }

  image.close?.();

  return smallest ? toJpegFile(smallest, file.name) : file;
};

/*
|--------------------------------------------------------------------------
| Prepare a picked file for upload
|--------------------------------------------------------------------------
|
| Resolves to `{ file }` with the file to actually upload (compressed where
| that helped), or `{ error }` with a message to show the guest. The size
| check deliberately runs last, on the compressed file — a 6 MB camera photo
| is fine, it just gets shrunk; only something still too big afterwards is
| refused.
|
*/

export const prepareDocumentForUpload = async (file) => {
  if (file.size <= COMPRESSION_TARGET_BYTES) {
    return { file };
  }

  if (!isImage(file)) {
    /*
     * PDFs can't be re-encoded here, so they're judged as-is.
     */
    if (file.size > MAX_FILE_BYTES) {
      return {
        error:
          `This file is ${formatFileSize(file.size)}. Please upload a PDF ` +
          `or photo under ${UPLOAD_LIMIT_MB} MB.`,
      };
    }

    return { file };
  }

  let compressed = file;

  try {
    compressed = await compressImage(file);
  } catch {
    /*
     * Formats the browser can't decode (HEIC outside Safari, mainly) keep
     * the original and get judged on their own size below.
     */
  }

  const prepared = compressed.size < file.size ? compressed : file;

  if (prepared.size > MAX_FILE_BYTES) {
    return {
      error:
        `This file is still ${formatFileSize(prepared.size)} after ` +
        `compressing — the limit is ${UPLOAD_LIMIT_MB} MB. Please upload a ` +
        `smaller photo or scan of the ID.`,
    };
  }

  return { file: prepared };
};

/*
|--------------------------------------------------------------------------
| Upload error messages
|--------------------------------------------------------------------------
*/

export const uploadErrorMessage = (err) => {
  /*
   * A 413 comes from the proxy, not the API, so there's no JSON body to
   * read a message out of — it would surface as the raw axios string
   * ("Request failed with status code 413") without this.
   */
  if (err?.response?.status === 413) {
    return (
      `This file is too large to upload. Please use a photo or PDF under ` +
      `${UPLOAD_LIMIT_MB} MB.`
    );
  }

  return (
    err?.response?.data?.message ||
    err?.message ||
    "Failed to upload document. Please try again."
  );
};
