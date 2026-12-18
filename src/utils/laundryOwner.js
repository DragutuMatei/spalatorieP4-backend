import { admin } from "./admin_fire.js";

// Singurul cont care poate activa/dezactiva spălătoria
const LAUNDRY_OWNER_EMAIL = "mateidr7@gmail.com";

// Verifică tokenul Firebase din header, nu datele trimise de client, ca să nu poată fi falsificat
const isLaundryOwnerRequest = async (req) => {
  const [scheme, token] = (req.headers.authorization || "").split(" ");
  if (scheme !== "Bearer" || !token) {
    return false;
  }

  try {
    const decoded = await admin.auth().verifyIdToken(token);
    return (
      decoded.email_verified === true &&
      decoded.email?.toLowerCase() === LAUNDRY_OWNER_EMAIL
    );
  } catch (error) {
    console.warn("Invalid token for laundry status change:", error.code);
    return false;
  }
};

export { isLaundryOwnerRequest };
