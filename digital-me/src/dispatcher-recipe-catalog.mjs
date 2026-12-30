// Reviewed source-only allowlist. Adding a recipe requires a protected source
// change; a grant or model response cannot register executable code.
//
// Reviewed repairs the scheduler may prove and publish, one entry each. This is data only:
// the change itself is an ordinary unified diff under digital-me/repairs/, reviewed like any
// other file. An entry registers a repair; it grants nothing, runs nothing by itself and can
// name no command, model or service. A mission still needs the owner's grant.
//
// To add one: put the diff in digital-me/repairs/<recipeId>.patch (it must change one or more
// digital-me/src modules and add the tests named in `regressions`, which fail without the
// source change), add the entry here, and run digital-me/test/dispatcher-patch-recipe.test.mjs.
// Once its change is on main the entry reports "already-applied". Keep it until its mission has
// the merge receipt, and always keep the newest one: the acceptance suite works on it.
export const reviewedRepairs=Object.freeze([
  Object.freeze({
    recipeId:'scheduler-refusal-reason',
    title:'fix(digital-me): name the check that stopped the scheduler',
    test:'digital-me/test/dispatcher-failure-reason.test.mjs',
    regressions:Object.freeze([
      'a ruleset without required signatures is named, and the start stays refused',
      'a source refusal never prints upstream text or unknown codes',
    ]),
    companions:Object.freeze([
      'digital-me/test/dispatcher-scheduler-runtime.test.mjs',
      'digital-me/test/dispatcher-github-evidence.test.mjs',
    ]),
  }),
  Object.freeze({
    recipeId:'scheduler-database-reason',
    title:'fix(digital-me): name a lost or slow database in the scheduler log',
    test:'digital-me/test/dispatcher-failure-reason.test.mjs',
    regressions:Object.freeze([
      'a dropped, hanging or slow database is named, though pg gives no code',
      'a temporary DNS failure is a network error',
    ]),
    companions:Object.freeze([
      'digital-me/test/dispatcher-scheduler-runtime.test.mjs',
    ]),
  }),
]);

export const reviewedDispatcherRecipeIds=Object.freeze([
  'admission-sqlstate-classification',
  'dispatcher-receipt-limit',
  'scheduler-evidence-exact-name',
  ...reviewedRepairs.map(repair=>repair.recipeId),
]);
export const isReviewedDispatcherRecipe=id=>reviewedDispatcherRecipeIds.includes(id);
