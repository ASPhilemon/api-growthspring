import "dotenv/config";

import nodemailer from "nodemailer";
import ejs from "ejs";
import path from "path";
import * as Errors from "../../utils/error-util.js";


// =========================================================
// EMAIL CONFIGURATION
// =========================================================

const BREVO_SMTP_USER = "b4bd3b001@smtp-brevo.com";

// This must be a sender that has been verified in Brevo.
const VERIFIED_SENDER_EMAIL = "blaisemwebe@gmail.com";
const VERIFIED_SENDER_NAME = "GrowthSpring";


// =========================================================
// DIAGNOSTICS
// =========================================================

// Shows exactly which email service file Node is executing.
console.log("EMAIL SERVICE FILE:", import.meta.url);

// Confirms configuration without printing the SMTP secret.
console.log("Email module configuration:", {
  host: "smtp-relay.brevo.com",
  port: 587,
  smtpUser: BREVO_SMTP_USER,
  brevoSecretLoaded: Boolean(process.env.BREVO_SECRET),
  brevoSecretLength: process.env.BREVO_SECRET?.length || 0,
  sender: VERIFIED_SENDER_EMAIL,
});


// =========================================================
// CREATE BREVO TRANSPORTER
// =========================================================

function createEmailTransporter() {
  if (!process.env.BREVO_SECRET) {
    throw new Error(
      "BREVO_SECRET is missing when creating the Brevo email transporter."
    );
  }

  return nodemailer.createTransport({
    host: "smtp-relay.brevo.com",
    port: 587,
    secure: false,

    auth: {
      user: BREVO_SMTP_USER,
      pass: process.env.BREVO_SECRET,
    },
  });
}


// =========================================================
// SAFE ATTACHMENT DIAGNOSTICS
// =========================================================

function getAttachmentDiagnostics(attachments = []) {
  return attachments.map((attachment) => ({
    filename: attachment.filename || null,

    path: attachment.path || null,

    contentType: attachment.contentType || null,

    hasContent: Boolean(attachment.content),

    contentLength:
      Buffer.isBuffer(attachment.content)
        ? attachment.content.length
        : typeof attachment.content === "string"
          ? attachment.content.length
          : null,
  }));
}


// =========================================================
// NORMAL EMAIL
// =========================================================

/**
 * Sends a normal HTML email.
 *
 * @param {string} sender
 *        Kept for compatibility with existing calls.
 *        The actual From email is currently the verified Brevo sender.
 *
 * @param {string} recipient
 *        Recipient email address.
 *
 * @param {string} subject
 *        Email subject.
 *
 * @param {string} message
 *        HTML message body.
 *
 * @param {Array} attachments
 *        Optional Nodemailer attachments.
 *
 * Example:
 *
 * [
 *   {
 *     filename: "statement.pdf",
 *     path: "C:/statements/statement.pdf"
 *   }
 * ]
 */
export async function sendEmail(
  sender,
  recipient,
  subject,
  message,
  attachments = []
) {
  // Do not restore the production-only check.
  // The application is intentionally sending from localhost.
  //
  // if (process.env.NODE_ENV !== "production" && recipient != "blaisemwebe@gmail.com") return;

  try {
    const mailOptions = {
      from: {
        name: VERIFIED_SENDER_NAME,
        address: VERIFIED_SENDER_EMAIL,
      },

      to: recipient,

      subject,

      html: message,

      attachments,
    };


    // Create transporter only when sending.
    const transporter = createEmailTransporter();


    console.log("Attempting to send email:", {
      provider: "Brevo",

      host: transporter.options.host,

      port: transporter.options.port,

      secure: transporter.options.secure,

      smtpUser: transporter.options.auth?.user,

      hasPassword: Boolean(
        transporter.options.auth?.pass
      ),

      from: VERIFIED_SENDER_EMAIL,

      requestedSender: sender,

      to: recipient,

      subject,

      attachmentCount: attachments.length,

      attachments:
        getAttachmentDiagnostics(attachments),
    });


    const info = await transporter.sendMail(
      mailOptions
    );


    console.log("Email sent successfully:", {
      messageId: info.messageId,

      accepted: info.accepted,

      rejected: info.rejected,

      recipient,

      attachmentCount: attachments.length,
    });


    return info;

  } catch (err) {
    console.error("Error sending email:", {
      message: err.message,

      code: err.code,

      command: err.command,

      response: err.response,

      responseCode: err.responseCode,

      recipient,

      attachmentCount: attachments.length,
    });


    throw new Errors.InternalServerError(
      "Failed to send email",
      err
    );
  }
}


// =========================================================
// EMAIL USING EJS TEMPLATE
// =========================================================

/**
 * Sends an email using a specified EJS template.
 *
 * @param {object} options
 *
 * @param {string} options.sender
 *        Sender identifier.
 *        Kept for compatibility with existing application calls.
 *
 * @param {string} options.recipient
 *        Recipient email address.
 *
 * @param {string} options.subject
 *        Email subject.
 *
 * @param {string} options.templateName
 *        Name of the EJS template file.
 *
 * @param {object} options.templateData
 *        Data injected into the EJS template.
 *
 * @param {string} options.templatesPath
 *        Absolute path to the directory containing the template.
 *
 * @param {Array} options.attachments
 *        Optional Nodemailer attachments.
 *
 * Example:
 *
 * attachments: [
 *   {
 *     filename: "GrowthSpring-Statement-July-2026.pdf",
 *     path: "C:/statements/statement.pdf"
 *   }
 * ]
 *
 * OR:
 *
 * attachments: [
 *   {
 *     filename: "GrowthSpring-Statement-July-2026.pdf",
 *     content: pdfBuffer,
 *     contentType: "application/pdf"
 *   }
 * ]
 */
export async function sendEmailWithTemplate({
  sender,
  recipient,
  subject,
  templateName,
  templateData,
  templatesPath,
  attachments = [],
}) {
  // Keep the production-only check disabled.
  //
  // if (process.env.NODE_ENV !== "production" && recipient != "blaisemwebe@gmail.com") return;

  try {
    // -----------------------------------------------------
    // 1. Validate template path
    // -----------------------------------------------------

    if (!templatesPath) {
      throw new Error(
        "templatesPath must be provided when sending emails with templates."
      );
    }


    if (!path.isAbsolute(templatesPath)) {
      console.warn(
        `Warning: Provided templatesPath "${templatesPath}" is not an absolute path. This might lead to issues.`
      );
    }


    // -----------------------------------------------------
    // 2. Construct full EJS template path
    // -----------------------------------------------------

    const templateFilePath = path.join(
      templatesPath,
      templateName
    );


    console.log("Rendering email template:", {
      templateFilePath,
      recipient,
    });


    // -----------------------------------------------------
    // 3. Render EJS template
    // -----------------------------------------------------

    const htmlMessage = await ejs.renderFile(
      templateFilePath,
      templateData
    );


    // -----------------------------------------------------
    // 4. Prepare email
    // -----------------------------------------------------

    const mailOptions = {
      from: {
        name: VERIFIED_SENDER_NAME,
        address: VERIFIED_SENDER_EMAIL,
      },

      to: recipient,

      subject,

      html: htmlMessage,

      attachments,
    };


    // -----------------------------------------------------
    // 5. Create Brevo transporter
    // -----------------------------------------------------

    const transporter =
      createEmailTransporter();


    // -----------------------------------------------------
    // 6. Diagnostic information
    // -----------------------------------------------------

    console.log(
      "Attempting to send template email:",
      {
        provider: "Brevo",

        host: transporter.options.host,

        port: transporter.options.port,

        secure: transporter.options.secure,

        smtpUser:
          transporter.options.auth?.user,

        hasPassword: Boolean(
          transporter.options.auth?.pass
        ),

        passwordLength:
          transporter.options.auth?.pass
            ?.length || 0,

        from: VERIFIED_SENDER_EMAIL,

        requestedSender: sender,

        to: recipient,

        subject,

        template: templateName,

        attachmentCount:
          attachments.length,

        attachments:
          getAttachmentDiagnostics(
            attachments
          ),
      }
    );


    // -----------------------------------------------------
    // 7. Send email
    // -----------------------------------------------------

    const info = await transporter.sendMail(
      mailOptions
    );


    // -----------------------------------------------------
    // 8. Success
    // -----------------------------------------------------

    console.log(
      "Template email sent successfully:",
      {
        messageId: info.messageId,

        accepted: info.accepted,

        rejected: info.rejected,

        recipient,

        attachmentCount:
          attachments.length,
      }
    );


    return info;

  } catch (error) {
    console.error(
      "Error preparing or sending email with template:",
      {
        message: error.message,

        code: error.code,

        command: error.command,

        response: error.response,

        responseCode:
          error.responseCode,

        recipient,

        templateName,

        attachmentCount:
          attachments.length,
      }
    );


    throw new Error(
      `Could not send email: ${error.message}`
    );
  }
}