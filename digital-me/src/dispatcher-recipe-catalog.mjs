// Reviewed source-only allowlist. Adding a recipe requires a protected source
// change; a grant or model response cannot register executable code.
export const reviewedDispatcherRecipeIds=Object.freeze([
  'admission-sqlstate-classification',
  'dispatcher-receipt-limit',
  'scheduler-evidence-exact-name',
]);
export const isReviewedDispatcherRecipe=id=>reviewedDispatcherRecipeIds.includes(id);
