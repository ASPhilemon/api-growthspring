import nodemailer from "nodemailer";
import ejs from "ejs"; 
import path from "path"; 
import * as Errors from "../../utils/error-util.js"

export async function sendEmail(
  sender,
  recipient,
  subject,
  message,
) {
  //Dont send email in non production environment
  if (process.env.NODE_ENV != "production") return;

  const transporter = nodemailer.createTransport({
    host: "live.smtp.mailtrap.io",
    port: 587,
    auth: {
      user: "api",
      pass: process.env.MAILTRAP_SECRET
    }
  });
  
  const mailOptions = {
    from:`<${sender}@growthspringers.com>`,
    to: recipient,
    subject: subject,
    html: message,
  };

  transporter.sendMail(mailOptions, (err)=>{
    if (err) throw new Errors.InternalServerError("Failed to send email", err)
  });

}


/**
 * Sends an email using a specified template and data, allowing for a custom template path.
 *
 * @param {object} options - Email options.
 * @param {string} options.sender - The sender's identifier (e.g., "growthspring").
 * @param {string} options.recipient - The recipient's email address.
 * @param {string} options.subject - The email subject.
 * @param {string} options.templateName - The name of the EJS template file.
 * @param {object} options.templateData - An object containing data to inject into the template.
 * @param {string} options.templatesPath - The absolute path to the directory where the templateName can be found.
 * This allows other services to specify their own template folders.
 * @throws {Error} If email sending fails or template cannot be rendered.
 */
export async function sendEmailWithTemplate({
  sender,
  recipient,
  subject,
  templateName,
  templateData,
  templatesPath,
  attachments = []          
}) {
  
  // Dont send email in non production environment
  //if (process.env.NODE_ENV != "production" && recipient != "blaisemwebe@gmail.com") return;//

  try {
    if (!templatesPath) {
      throw new Error("templatesPath must be provided when sending emails with templates.");
    }
    if (!path.isAbsolute(templatesPath)) {
      console.warn(`Warning: Provided templatesPath "${templatesPath}" is not an absolute path. This might lead to issues.`);
    }

    const templateFilePath = path.join(templatesPath, templateName);
    const htmlMessage = await ejs.renderFile(templateFilePath, templateData);

    const transporter = nodemailer.createTransport({
      host: "live.smtp.mailtrap.io",
      port: 587,
      auth: {
        user: "api",
        pass: process.env.MAILTRAP_SECRET
      }
    });

    const mailOptions = {
      from: `<${sender}@growthspringers.com>`,
      to: recipient,
      subject: subject,
      html: htmlMessage,
      attachments: attachments   
    };

    await transporter.sendMail(mailOptions);   // changed to await for cleaner error handling

    console.log("Email sent successfully with attachment(s)!");
  } catch (error) {
    console.error("Error preparing or sending email with template:", error);
    throw new Error(`Could not send email: ${error.message}`);
  }
}