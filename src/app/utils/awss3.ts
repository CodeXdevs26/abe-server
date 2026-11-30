import { DeleteObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";
import { S3Client } from "@aws-sdk/client-s3";
import config from "../config";
import multer, { memoryStorage } from "multer";
import { TFile } from "../interface/file.interface";
import { AppError } from "../classes/appError";

const endpoint = config.aws.endpoint?.replace(/\/+$/, "");

export const s3Client = new S3Client({
  region: config.aws.region,
  credentials: {
    accessKeyId: `${config.aws.accessKeyId}`,
    secretAccessKey: `${config.aws.secretAccessKey}`,
  },
  // S3-compatible providers need the custom endpoint and path-style URLs
  ...(endpoint && { endpoint, forcePathStyle: true }),
});

// Public URL prefix for stored objects (always ends with "/")
const publicBaseUrl = (() => {
  const base =
    config.aws.s3BaseUrl ||
    (endpoint
      ? `${endpoint}/${config.aws.bucket}`
      : `https://${config.aws.bucket}.s3.${config.aws.region}.amazonaws.com`);
  return base.endsWith("/") ? base : `${base}/`;
})();

export const uploadWithMulter = multer({
  storage: memoryStorage(),
});

// Temporary: the bucket has no public read access, so uploaded files can't be
// served. Until it does, every upload returns this placeholder image instead.
// Set USE_PLACEHOLDER_UPLOAD to false to restore real uploads.
const USE_PLACEHOLDER_UPLOAD = true;
const PLACEHOLDER_UPLOAD_URL =
  "https://consultz.lon1.digitaloceanspaces.com/images/man-portrait-1796012358632-17omxk.jpg";

//upload a single file
export const uploadToS3 = async (file: TFile): Promise<string> => {
  if (USE_PLACEHOLDER_UPLOAD) return PLACEHOLDER_UPLOAD_URL;

  const fileName = `discount-me/${Date.now()}-${file.originalname}`;

  const command = new PutObjectCommand({
    Bucket: config.aws.bucket,
    Key: fileName,
    Body: file.buffer,
    ContentType: file.mimetype,
  });

  try {
    const key = await s3Client.send(command);
    if (!key) {
      throw new AppError(400, "File Upload failed");
    }
    const url = `${publicBaseUrl}${fileName}`;
    if (!url) throw new AppError(400, "File Upload failed");

    return url;
  } catch (error) {
    console.log(error);
    throw new AppError(400, "File Upload failed");
  }
};

// // delete file from s3 bucket
export const deleteFromS3 = async (url: string) => {
  if (!url?.startsWith(publicBaseUrl)) return;
  const key = decodeURIComponent(url.slice(publicBaseUrl.length));

  try {
    const command = new DeleteObjectCommand({
      Bucket: config.aws.bucket,
      Key: key,
    });
    await s3Client.send(command);
  } catch (error) {
    console.log("🚀 ~ deleteFromS3 ~ error:", error);
  }
};
