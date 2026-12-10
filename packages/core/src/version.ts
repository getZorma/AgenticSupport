/**
 * Version des laufenden Images (z. B. „0.8.4“). Der Release-Build setzt sie über das Build-Argument APP_VERSION;
 * außerhalb eines Release-Images („dev“) ist sie nicht bekannt.
 */
export const APP_VERSION: string = process.env.APP_VERSION?.trim() || "dev";
