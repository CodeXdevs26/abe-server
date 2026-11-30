import fs from "fs/promises";
import axios from "axios";
import config from "../config";

type Replacements = Record<string, string | number>;

/**
 * Sends a templated email through the external email service.
 * Never throws: callers do not await it, so a failure here is logged instead
 * of surfacing as an unhandled rejection.
 */
export const sendEmail = async (
  to: string,
  subject: string,
  templatePath: string,
  replacements: Replacements,
): Promise<boolean> => {
  try {
    if (!config.emailSendingApi) {
      console.error("Email not sent: SEND_EMAIL_URL is not configured");
      return false;
    }

    let emailContent = await fs.readFile(templatePath, "utf8");
    const values: Replacements = {
      year: new Date().getFullYear().toString(),
      ...replacements,
    };
    for (const [key, value] of Object.entries(values)) {
      emailContent = emailContent.split(`{{${key}}}`).join(String(value));
    }

    await axios.post(
      config.emailSendingApi,
      { to, subject, html: emailContent },
      { timeout: 15000 },
    );
    return true;
  } catch (error: any) {
    console.error(`Email to ${to} failed:`, error?.message ?? error);
    return false;
  }
};
