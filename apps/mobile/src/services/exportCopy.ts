/**
 * Fixed copy shared by the export service and the controls that start an
 * export.
 *
 * One string, so a refused save reads identically whichever surface produced
 * it. It carries no platform text, path, URL or token, and the typographic
 * apostrophe matches the rest of the product's copy.
 */
export const SAVE_FAILED_MESSAGE = "That file couldn’t be saved. Try again.";
