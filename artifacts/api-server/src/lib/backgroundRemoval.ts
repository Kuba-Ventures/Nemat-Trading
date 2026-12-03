// Background removal for product images, done by Cloudinary's AI background
// removal transformation (e_background_removal) on the shop's own Cloudinary
// cloud. remove.bg shut down its self-serve API on 1 December 2026.
//
// No API secret is needed: an image that isn't on our cloud yet is uploaded
// through the same unsigned preset the admin uses, then the transformed copy is
// read from the delivery URL. The first request for a new image answers 423
// while Cloudinary works on it, so the copy is polled until it is ready.

const defaultCloudinaryCloudName = "djggnxvt0";
const defaultCloudinaryUploadPreset = "Nemat_Trading";
const backgroundRemovalTransformation = "e_background_removal/f_png";
const pollIntervalMilliseconds = 3_000;
const pollTimeoutMilliseconds = 90_000;
const requestTimeoutMilliseconds = 30_000;

export function cloudinaryCloudName(): string {
  return process.env.CLOUDINARY_CLOUD_NAME || defaultCloudinaryCloudName;
}

export function cloudinaryUploadPreset(): string {
  return process.env.CLOUDINARY_UPLOAD_PRESET || defaultCloudinaryUploadPreset;
}

const uploadPathPattern = (cloudName: string) =>
  new RegExp(`^https?://res\\.cloudinary\\.com/${cloudName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/image/upload/`);

export function isOnOurCloudinary(imageUrl: string, cloudName = cloudinaryCloudName()): boolean {
  return uploadPathPattern(cloudName).test(imageUrl);
}

// https://res.cloudinary.com/<cloud>/image/upload/v123/id.png
//   -> https://res.cloudinary.com/<cloud>/image/upload/e_background_removal/f_png/v123/id.png
export function backgroundRemovedUrl(cloudinaryImageUrl: string, cloudName = cloudinaryCloudName()): string {
  const pattern = uploadPathPattern(cloudName);
  const match = cloudinaryImageUrl.match(pattern);
  if (!match) throw new Error("Not an image on the shop's Cloudinary");
  return `${match[0]}${backgroundRemovalTransformation}/${cloudinaryImageUrl.slice(match[0].length)}`;
}

async function uploadRemoteImage(imageUrl: string): Promise<string> {
  const form = new FormData();
  form.append("file", imageUrl);
  form.append("upload_preset", cloudinaryUploadPreset());
  const response = await fetch(`https://api.cloudinary.com/v1_1/${encodeURIComponent(cloudinaryCloudName())}/image/upload`, {
    method: "POST",
    body: form,
    signal: AbortSignal.timeout(requestTimeoutMilliseconds),
  });
  const body = (await response.json().catch(() => null)) as { secure_url?: string; error?: { message?: string } } | null;
  if (!response.ok || !body?.secure_url) {
    throw new Error(`Couldn't copy the image to Cloudinary: ${body?.error?.message ?? response.status}`);
  }
  return body.secure_url;
}

const sleep = (milliseconds: number) => new Promise((resolve) => setTimeout(resolve, milliseconds));

// Returns the transparent PNG's bytes.
export async function removeBackground(imageUrl: string): Promise<Buffer> {
  const sourceUrl = isOnOurCloudinary(imageUrl) ? imageUrl : await uploadRemoteImage(imageUrl);
  const transformedUrl = backgroundRemovedUrl(sourceUrl);
  const deadline = Date.now() + pollTimeoutMilliseconds;

  while (true) {
    const response = await fetch(transformedUrl, { signal: AbortSignal.timeout(requestTimeoutMilliseconds) });
    if (response.ok) return Buffer.from(await response.arrayBuffer());
    if (response.status !== 423) {
      const cloudinaryError = response.headers.get("x-cld-error");
      throw new Error(`Cloudinary background removal failed (${response.status}${cloudinaryError ? `: ${cloudinaryError}` : ""})`);
    }
    if (Date.now() + pollIntervalMilliseconds > deadline) {
      throw new Error("Cloudinary is still removing the background. Try again in a minute.");
    }
    await sleep(pollIntervalMilliseconds);
  }
}
