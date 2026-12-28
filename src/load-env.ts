// Loads .env into process.env. Import this before anything that reads the
// environment when it is first loaded (the logger reads LOG_LEVEL,
// TESTINGBOT_DEBUG and NODE_ENV that way).
import dotenv from "dotenv";

dotenv.config();
