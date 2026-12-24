// *****************************************************************************
// Copyright (C) 2024-2026 cook.md and contributors
//
// SPDX-License-Identifier: AGPL-3.0-only WITH LicenseRef-cooklang-theia-linking-exception
//
// This program is free software: you can redistribute it and/or modify it
// under the terms of the GNU Affero General Public License version 3 as
// published by the Free Software Foundation, with the linking exception
// documented in NOTICE.md.
//
// See LICENSE-AGPL for the full license text.
// *****************************************************************************

use napi::threadsafe_function::{ErrorStrategy, ThreadsafeFunction, ThreadsafeFunctionCallMode};
use napi_derive::napi;
use serde::{Deserialize, Serialize};
use std::sync::Arc;
use tokio::sync::mpsc;

mod shopping_list;
mod pantry_file;

use camino::Utf8PathBuf;

// ── Sync globals ─────────────────────────────────────────────────────────────

/// Shared state that tracks the current sync status, updated by the listener.
struct SyncStatusState {
    status: String,
    last_error: Option<String>,
    last_synced: Option<String>,
}

impl Default for SyncStatusState {
    fn default() -> Self {
        Self {
            status: "idle".to_string(),
            last_error: None,
            last_synced: None,
        }
    }
}

impl SyncStatusState {
    /// Serialize current state to a JSON string for the JS callback.
    fn to_json(&self) -> String {
        serde_json::json!({
            "status": self.status,
            "lastError": self.last_error,
            "lastSynced": self.last_synced,
        })
        .to_string()
    }
}

/// Global JS callback invoked on every status change from the sync client.
static SYNC_STATUS_CALLBACK: std::sync::Mutex<Option<ThreadsafeFunction<String, ErrorStrategy::Fatal>>> =
    std::sync::Mutex::new(None);

/// Notify the registered JS callback (if any) with the current state.
fn notify_js_callback(state: &SyncStatusState) {
    let cb = SYNC_STATUS_CALLBACK.lock().unwrap();
    if let Some(ref tsfn) = *cb {
        tsfn.call(state.to_json(), ThreadsafeFunctionCallMode::NonBlocking);
    }
}

/// True when `message` is the stringified form of a sync failure caused by a
/// lapsed/missing sync entitlement (the server's HTTP 402 response), as
/// surfaced by `cooklang_sync_client::SyncError::PaymentRequired`.
///
/// This has to match on text because `SyncStatusListener::on_complete` only
/// gives us a `String` (built with `format!("{:?}", err)` — see `start_sync`
/// below and `cooklang_sync_client::run_async`). Every call site propagates
/// `SyncError::PaymentRequired` unchanged (pinned rev
/// 3464309f8799732f765fc1d99a01a310cbba3df7 fixed `syncer::download_loop`,
/// which used to re-wrap it into `SyncError::Unknown(format!("Check download
/// failed: {e}"))`, losing the variant on the very call that usually hits the
/// server first), so `message` today is just the Debug'd variant name
/// "PaymentRequired".
///
/// The direct forms are matched by *exact* (trimmed) equality, not
/// substring — an unrelated error whose message merely contains
/// "PaymentRequired" (e.g. an `IoError` on a file or folder path literally
/// named that) must not paywall the sync UI. The wrapped-prefix check is
/// kept as a narrow, `.contains`-based fallback for the one known shape a
/// future regression could reintroduce: `Unknown(format!("Check download
/// failed: {e}"))`, which embeds `PaymentRequired`'s `Display` text
/// ("Sync requires a paid plan") after that fixed prefix.
fn is_payment_required_error(message: &str) -> bool {
    const WRAPPED_PREFIX: &str = "Check download failed: Sync requires a paid plan";
    let trimmed = message.trim();
    trimmed == "PaymentRequired" || trimmed == "Sync requires a paid plan" || message.contains(WRAPPED_PREFIX)
}

impl SyncStatusState {
    /// Applies a `SyncStatusListener::on_status_changed` event, mirroring the
    /// mapping `NapiSyncStatusListener` sends to JS. Split out from the trait
    /// impl so it can be unit-tested without going through
    /// `notify_js_callback` (whose `ThreadsafeFunction::call` needs the real
    /// napi runtime and can't link in a plain `cargo test` binary).
    fn apply_status_changed(&mut self, status: cooklang_sync_client::SyncStatus) {
        match status {
            cooklang_sync_client::SyncStatus::Idle => {
                self.status = "idle".to_string();
            }
            cooklang_sync_client::SyncStatus::Syncing => {
                self.status = "syncing".to_string();
            }
            cooklang_sync_client::SyncStatus::Indexing => {
                self.status = "indexing".to_string();
            }
            cooklang_sync_client::SyncStatus::Downloading => {
                self.status = "downloading".to_string();
            }
            cooklang_sync_client::SyncStatus::Uploading => {
                self.status = "uploading".to_string();
            }
            cooklang_sync_client::SyncStatus::Error { message } => {
                if is_payment_required_error(&message) {
                    self.status = "payment_required".to_string();
                    self.last_error = None;
                } else {
                    self.status = "error".to_string();
                    self.last_error = Some(message);
                }
            }
        }
    }

    /// Applies a `SyncStatusListener::on_complete` event. See
    /// `apply_status_changed` for why this is a plain method rather than
    /// living directly in the trait impl.
    fn apply_complete(&mut self, success: bool, message: Option<String>) {
        if success {
            self.status = "idle".to_string();
            self.last_error = None;
            self.last_synced = Some(chrono::Utc::now().to_rfc3339());
        } else {
            let message = message.unwrap_or_else(|| "Sync failed".to_string());
            if is_payment_required_error(&message) {
                self.status = "payment_required".to_string();
                self.last_error = None;
            } else {
                self.status = "error".to_string();
                self.last_error = Some(message);
            }
        }
    }
}

/// Listener that receives callbacks from `cooklang-sync-client` and updates
/// the shared `SyncStatusState`, then notifies the JS callback.
struct NapiSyncStatusListener {
    state: Arc<std::sync::Mutex<SyncStatusState>>,
}

impl cooklang_sync_client::SyncStatusListener for NapiSyncStatusListener {
    fn on_status_changed(&self, status: cooklang_sync_client::SyncStatus) {
        let mut state = self.state.lock().unwrap();
        state.apply_status_changed(status);
        notify_js_callback(&state);
    }

    fn on_complete(&self, success: bool, message: Option<String>) {
        let mut state = self.state.lock().unwrap();
        state.apply_complete(success, message);
        notify_js_callback(&state);
    }
}

/// Global sync context so we can cancel a running sync from `stop_sync`.
static SYNC_CONTEXT: std::sync::Mutex<Option<Arc<cooklang_sync_client::SyncContext>>> =
    std::sync::Mutex::new(None);

/// Global shared status state so `get_sync_status` can read the latest values.
static SYNC_STATUS_STATE: std::sync::OnceLock<Arc<std::sync::Mutex<SyncStatusState>>> =
    std::sync::OnceLock::new();

fn get_sync_status_state() -> Arc<std::sync::Mutex<SyncStatusState>> {
    SYNC_STATUS_STATE
        .get_or_init(|| Arc::new(std::sync::Mutex::new(SyncStatusState::default())))
        .clone()
}

#[derive(Serialize)]
pub struct ParseResult {
    pub recipe: Option<serde_json::Value>,
    /// The recipe's display title from its metadata, resolved by cooklang-rs
    /// (`title:`), falling back to a legacy `name:` key. `None` when neither
    /// is a non-blank string, so callers fall back to the file name.
    pub title: Option<String>,
    pub errors: Vec<DiagnosticInfo>,
    pub warnings: Vec<DiagnosticInfo>,
}

#[derive(Serialize)]
pub struct DiagnosticInfo {
    pub message: String,
    pub severity: String,
}

/// Parse a Cooklang recipe text and return the parsed result as JSON.
#[napi]
pub fn parse(input: String) -> napi::Result<String> {
    let parser = cooklang::CooklangParser::new(
        cooklang::Extensions::all(),
        Default::default(),
    );

    let result = parser.parse(&input);
    let report = result.report();

    let errors: Vec<DiagnosticInfo> = report
        .errors()
        .map(|e| DiagnosticInfo {
            message: e.message.to_string(),
            severity: "error".to_string(),
        })
        .collect();

    let warnings: Vec<DiagnosticInfo> = report
        .warnings()
        .map(|w| DiagnosticInfo {
            message: w.message.to_string(),
            severity: "warning".to_string(),
        })
        .collect();

    let recipe = result.output().map(|r| {
        serde_json::to_value(r).unwrap_or(serde_json::Value::Null)
    });
    let title = result.output().and_then(|r| recipe_title(&r.metadata));

    let parse_result = ParseResult {
        recipe,
        title,
        errors,
        warnings,
    };

    serde_json::to_string(&parse_result)
        .map_err(|e| napi::Error::from_reason(e.to_string()))
}

/// The recipe's display title: the std `title` key, or a legacy `name` key so
/// recipes written before `title` was documented keep their heading.
fn recipe_title(metadata: &cooklang::Metadata) -> Option<String> {
    metadata
        .title()
        .or_else(|| metadata.get("name").and_then(|name| name.as_str()))
        .map(str::trim)
        .filter(|title| !title.is_empty())
        .map(str::to_string)
}

/// Input for a single recipe when generating a shopping list.
#[derive(Deserialize)]
pub struct RecipeInput {
    pub content: String,
    pub scale: f64,
    /// What to call this recipe in each item's `sources`, usually its path.
    /// Unlabelled recipes are aggregated but named nowhere.
    #[serde(default)]
    pub source: Option<String>,
}

/// A single ingredient line in a shopping list category.
#[derive(Serialize)]
pub struct ShoppingListItem {
    pub name: String,
    pub quantities: String,
    /// Labels of the recipes this item comes from, in input order. Free-hand
    /// lines add none; left out of the JSON when empty.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub sources: Vec<String>,
}

/// A named category (aisle) containing shopping list items.
#[derive(Serialize)]
pub struct ShoppingListCategory {
    pub name: String,
    pub items: Vec<ShoppingListItem>,
}

/// The result returned by `generate_shopping_list`.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShoppingListResult {
    /// Ingredients grouped by aisle category (empty when no aisle config is given).
    pub categories: Vec<ShoppingListCategory>,
    /// Ingredients that did not match any aisle category, or all ingredients when
    /// no aisle config is given.
    pub other: ShoppingListCategory,
    /// Names of ingredients found in the pantry (subtracted from the list).
    pub pantry_items: Vec<String>,
}

/// Recipe labels by lower-cased list name.
type SourcesByName = std::collections::HashMap<String, Vec<String>>;

/// Convert an `IngredientList` into a `ShoppingListCategory` with the given name.
fn ingredient_list_to_category(
    name: String,
    list: cooklang::ingredient_list::IngredientList,
    sources: &SourcesByName,
) -> ShoppingListCategory {
    let items = list
        .into_iter()
        .map(|(ingredient_name, quantity)| ShoppingListItem {
            sources: sources.get(&ingredient_name.to_lowercase()).cloned().unwrap_or_default(),
            name: ingredient_name,
            quantities: quantity.to_string(),
        })
        .collect();
    ShoppingListCategory { name, items }
}

/// A free-hand line from `.shopping-list` (`milk{2%l}`, `bread`).
#[derive(Deserialize)]
pub struct FreeHandInput {
    pub name: String,
    /// Raw quantity text as in the file: `2%l`, `3`, `a pinch`.
    pub quantity: Option<String>,
}

/// Generate a shopping list from one or more Cooklang recipes.
///
/// - `recipes_json` – JSON array of `{ content: string, scale: number }` objects.
/// - `aisle_conf` – optional aisle configuration text (cooklang shopping-list format).
/// - `pantry_conf` – optional pantry configuration text (TOML format).
/// - `free_hand_json` – optional JSON array of `{ name, quantity? }` free-hand
///   lines, merged in unscaled like CookCLI's extra items.
///
/// Returns a JSON-serialized `ShoppingListResult`.
#[napi]
pub fn generate_shopping_list(
    recipes_json: String,
    aisle_conf: Option<String>,
    pantry_conf: Option<String>,
    free_hand_json: Option<String>,
) -> napi::Result<String> {
    let recipe_inputs: Vec<RecipeInput> = serde_json::from_str(&recipes_json)
        .map_err(|e| napi::Error::from_reason(format!("Failed to parse recipes JSON: {e}")))?;
    let free_hand: Vec<FreeHandInput> = match free_hand_json.as_deref() {
        Some(json) => serde_json::from_str(json)
            .map_err(|e| napi::Error::from_reason(format!("Failed to parse free-hand JSON: {e}")))?,
        None => Vec::new(),
    };
    let result = build_shopping_list(
        &recipe_inputs,
        &free_hand,
        aisle_conf.as_deref(),
        pantry_conf.as_deref(),
    );
    serde_json::to_string(&result)
        .map_err(|e| napi::Error::from_reason(e.to_string()))
}

/// Add one free-hand line the way CookCLI adds an extra item: parsed as the
/// single ingredient `@name{quantity}`, so `2%l` and `1/2%cup` keep their
/// units and merge with recipe amounts. Not scaled. A line the parser cannot
/// read as one ingredient is still listed, by name, with no amount.
fn add_free_hand(
    list: &mut cooklang::ingredient_list::IngredientList,
    parser: &cooklang::CooklangParser,
    item: &FreeHandInput,
) {
    let name = item.name.trim();
    let name = name.strip_prefix('@').unwrap_or(name).trim();
    if name.is_empty() {
        return;
    }
    let quantity = item.quantity.as_deref().unwrap_or("").trim();
    let line = format!("@{name}{{{quantity}}}");
    if let Some(recipe) = parser.parse(&line).into_output() {
        if recipe.ingredients.len() == 1 && recipe.ingredients[0].name.trim() == name {
            list.add_recipe(&recipe, parser.converter(), false);
            return;
        }
    }
    list.add_ingredient(
        name.to_string(),
        &cooklang::quantity::GroupedQuantity::empty(),
        parser.converter(),
    );
}

/// Merge entries whose names differ only in case (`Sugar`, `sugar`) under the
/// first spelling seen, as CookCLI does (cooklang/cookcli#694).
fn merge_case_variants(
    list: cooklang::ingredient_list::IngredientList,
    converter: &cooklang::Converter,
) -> cooklang::ingredient_list::IngredientList {
    let mut spellings: std::collections::HashMap<String, String> = std::collections::HashMap::new();
    let mut merged = cooklang::ingredient_list::IngredientList::new();
    for (name, quantity) in list.iter() {
        let name = spellings
            .entry(name.to_lowercase())
            .or_insert_with(|| name.clone());
        merged.add_ingredient(name.clone(), quantity, converter);
    }
    merged
}

/// The aggregation behind `generate_shopping_list`, free of NAPI so it can be
/// unit-tested.
fn build_shopping_list(
    recipe_inputs: &[RecipeInput],
    free_hand: &[FreeHandInput],
    aisle_conf: Option<&str>,
    pantry_conf: Option<&str>,
) -> ShoppingListResult {
    let parser = cooklang::CooklangParser::new(
        cooklang::Extensions::all(),
        Default::default(),
    );
    let converter = parser.converter();

    // Parse each recipe, scale it, and accumulate into the ingredient list.
    let mut ingredient_list = cooklang::ingredient_list::IngredientList::new();
    // (lower-cased ingredient name, recipe label), in input order.
    let mut labelled_names: Vec<(String, &str)> = Vec::new();
    for input in recipe_inputs {
        let mut recipe = match parser.parse(&input.content).into_output() {
            Some(r) => r,
            None => continue,
        };
        if (input.scale - 1.0).abs() > f64::EPSILON {
            recipe.scale(input.scale, converter);
        }
        if let Some(source) = input.source.as_deref() {
            // `from_recipe` lists exactly the names `add_recipe` adds below.
            let own = cooklang::ingredient_list::IngredientList::from_recipe(&recipe, converter, false);
            labelled_names.extend(own.iter().map(|(name, _)| (name.to_lowercase(), source)));
        }
        ingredient_list.add_recipe(&recipe, converter, false);
    }
    for item in free_hand {
        add_free_hand(&mut ingredient_list, &parser, item);
    }
    let mut ingredient_list = merge_case_variants(ingredient_list, converter);

    // Parse optional aisle configuration.
    let aisle = aisle_conf
        .map(cooklang::aisle::parse_lenient)
        .and_then(|pass| pass.into_output());

    // Normalise ingredient names to common names when aisle config is available.
    if let Some(ref a) = aisle {
        ingredient_list = ingredient_list.use_common_names(a, converter);
    }

    // Case merging keeps the lower-cased name; `use_common_names` looks names
    // up lower-cased too, so each recipe name lands on the same list entry.
    let common_names = aisle.as_ref().map(|a| a.ingredients_info()).unwrap_or_default();
    let mut sources = SourcesByName::new();
    for (name, source) in labelled_names {
        let listed = common_names
            .get(&name)
            .map(|info| info.common_name.to_lowercase())
            .unwrap_or(name);
        let labels = sources.entry(listed).or_default();
        if !labels.iter().any(|label| label == source) {
            labels.push(source.to_string());
        }
    }

    // Parse optional pantry configuration and collect the names of subtracted items.
    let mut pantry_item_names: Vec<String> = Vec::new();
    if let Some(pantry_text) = pantry_conf {
        let pantry = cooklang::pantry::parse_lenient(pantry_text).into_output();
        if let Some(ref p) = pantry {
            // Record which ingredients are covered by the pantry before subtracting.
            for (name, _) in ingredient_list.iter() {
                if p.has_ingredient(name) {
                    pantry_item_names.push(name.clone());
                }
            }
            ingredient_list = ingredient_list.subtract_pantry(p, converter);
        }
    }

    // Categorise by aisle (or leave everything in "other").
    if let Some(ref a) = aisle {
        let categorized = ingredient_list.categorize(a);
        let categories: Vec<ShoppingListCategory> = categorized
            .categories
            .into_iter()
            .map(|(name, list)| ingredient_list_to_category(name, list, &sources))
            .collect();
        let other = ingredient_list_to_category("other".to_string(), categorized.other, &sources);
        ShoppingListResult {
            categories,
            other,
            pantry_items: pantry_item_names,
        }
    } else {
        // No aisle config – put everything in "other".
        let other = ingredient_list_to_category("other".to_string(), ingredient_list, &sources);
        ShoppingListResult {
            categories: Vec::new(),
            other,
            pantry_items: pantry_item_names,
        }
    }
}

#[cfg(test)]
mod generate_shopping_list_tests {
    use super::*;

    fn free_hand(name: &str, quantity: Option<&str>) -> FreeHandInput {
        FreeHandInput { name: name.to_string(), quantity: quantity.map(str::to_string) }
    }

    fn other(result: &ShoppingListResult) -> Vec<(String, String)> {
        result.other.items.iter().map(|i| (i.name.clone(), i.quantities.clone())).collect()
    }

    fn labelled(content: &str, scale: f64, source: &str) -> RecipeInput {
        RecipeInput { content: content.to_string(), scale, source: Some(source.to_string()) }
    }

    /// `name` → `sources` for every listed item, aisles included.
    fn sources(result: &ShoppingListResult) -> Vec<(String, Vec<String>)> {
        let mut rows: Vec<(String, Vec<String>)> = result
            .categories
            .iter()
            .chain(std::iter::once(&result.other))
            .flat_map(|category| category.items.iter())
            .map(|item| (item.name.clone(), item.sources.clone()))
            .collect();
        rows.sort();
        rows
    }

    fn strings(values: &[&str]) -> Vec<String> {
        values.iter().map(|value| value.to_string()).collect()
    }

    #[test]
    fn each_item_names_the_recipes_it_comes_from() {
        let recipes = [
            labelled("Fry @garlic{2%cloves} and @onion{1}.", 2.0, "Dinner/Pasta.cook"),
            labelled("Add @garlic{1%clove} and @basil.", 1.0, "Soup.cook"),
        ];
        let result = build_shopping_list(&recipes, &[], None, None);
        assert_eq!(sources(&result), vec![
            ("basil".to_string(), strings(&["Soup.cook"])),
            ("garlic".to_string(), strings(&["Dinner/Pasta.cook", "Soup.cook"])),
            ("onion".to_string(), strings(&["Dinner/Pasta.cook"])),
        ]);
    }

    #[test]
    fn sources_follow_case_merging() {
        let recipes = [
            labelled("Add @Sugar{1%tsp}.", 1.0, "Tea.cook"),
            labelled("Add @sugar{2%tsp}.", 1.0, "Cake.cook"),
        ];
        let result = build_shopping_list(&recipes, &[], None, None);
        assert_eq!(sources(&result), vec![("Sugar".to_string(), strings(&["Tea.cook", "Cake.cook"]))]);
    }

    #[test]
    fn sources_follow_aisle_common_names() {
        let aisle = "[produce]\ntomatoes|tomato\n";
        let recipes = [
            labelled("Add @tomato{1}.", 1.0, "Salad.cook"),
            labelled("Add @Tomatoes{2}.", 1.0, "Sauce.cook"),
        ];
        let result = build_shopping_list(&recipes, &[], Some(aisle), None);
        assert_eq!(result.categories[0].name, "produce");
        assert_eq!(sources(&result), vec![("tomatoes".to_string(), strings(&["Salad.cook", "Sauce.cook"]))]);
    }

    #[test]
    fn a_recipe_listed_twice_is_named_once() {
        let recipes = [
            labelled("Add @milk{1%l}.", 1.0, "Pancakes.cook"),
            labelled("Add @milk{1%l}.", 2.0, "Pancakes.cook"),
        ];
        let result = build_shopping_list(&recipes, &[], None, None);
        assert_eq!(sources(&result), vec![("milk".to_string(), strings(&["Pancakes.cook"]))]);
    }

    #[test]
    fn free_hand_lines_add_no_sources() {
        let recipes = [labelled("Add @milk{500%ml}.", 1.0, "Pancakes.cook")];
        let result = build_shopping_list(&recipes, &[free_hand("milk", Some("1%l")), free_hand("bread", None)], None, None);
        assert_eq!(sources(&result), vec![
            ("bread".to_string(), Vec::new()),
            ("milk".to_string(), strings(&["Pancakes.cook"])),
        ]);
    }

    #[test]
    fn partly_covered_pantry_items_keep_their_sources() {
        let pantry = "[pantry]\nflour = \"100%g\"\n";
        let recipes = [
            labelled("Add @flour{200%g}.", 1.0, "Bread.cook"),
            labelled("Add @flour{50%g}.", 1.0, "Roux.cook"),
        ];
        let result = build_shopping_list(&recipes, &[], None, Some(pantry));
        assert_eq!(other(&result), vec![("flour".to_string(), "150 g".to_string())]);
        assert_eq!(sources(&result), vec![("flour".to_string(), strings(&["Bread.cook", "Roux.cook"]))]);
    }

    #[test]
    fn unlabelled_recipes_serialize_without_sources() {
        let recipes: Vec<RecipeInput> = serde_json::from_str(r#"[{"content": "Add @milk{1%l}.", "scale": 1}]"#).unwrap();
        let json = serde_json::to_string(&build_shopping_list(&recipes, &[], None, None)).unwrap();
        assert!(!json.contains("sources"), "{json}");
    }

    #[test]
    fn free_hand_lines_merge_with_recipe_ingredients_unscaled() {
        let recipes = [RecipeInput { content: "Add @milk{500%ml} and @flour{200%g}.".into(), scale: 2.0, source: None }];
        let items = [
            free_hand("Milk", Some("2%l")),
            free_hand("lemons", Some("3")),
            free_hand("bread", None),
            free_hand("salt", Some("a pinch")),
            free_hand("olive oil", Some("1/2%cup")),
        ];
        let result = build_shopping_list(&recipes, &items, None, None);
        let mut rows = other(&result);
        rows.sort();
        assert_eq!(rows, vec![
            ("bread".to_string(), "".to_string()),
            ("flour".to_string(), "400 g".to_string()),
            ("lemons".to_string(), "3".to_string()),
            ("milk".to_string(), "3 l".to_string()),
            ("olive oil".to_string(), "1/2 c".to_string()),
            ("salt".to_string(), "a pinch".to_string()),
        ]);
    }

    #[test]
    fn free_hand_only_list_is_categorised() {
        let aisle = "[dairy]\nmilk\n";
        let result = build_shopping_list(&[], &[free_hand("milk", Some("1%l")), free_hand("bread", None)], Some(aisle), None);
        assert_eq!(result.categories.len(), 1);
        assert_eq!(result.categories[0].name, "dairy");
        assert_eq!(result.categories[0].items[0].name, "milk");
        assert_eq!(other(&result), vec![("bread".to_string(), "".to_string())]);
    }

    #[test]
    fn odd_names_are_listed_by_name() {
        let items = [free_hand("@ salt # sea", None), free_hand("7up", Some("2")), free_hand("  ", None)];
        let result = build_shopping_list(&[], &items, None, None);
        let names: Vec<String> = result.other.items.iter().map(|i| i.name.clone()).collect();
        assert!(names.contains(&"7up".to_string()), "{names:?}");
        assert!(names.contains(&"salt # sea".to_string()), "{names:?}");
        assert_eq!(names.len(), 2);
    }
}

// ── Menu parsing ─────────────────────────────────────────────────────────────

#[derive(Serialize)]
pub struct MenuParseResult {
    pub metadata: Option<MenuMetadata>,
    pub sections: Vec<MenuSection>,
    pub errors: Vec<DiagnosticInfo>,
    pub warnings: Vec<DiagnosticInfo>,
}

#[derive(Serialize)]
pub struct MenuMetadata {
    pub servings: Option<String>,
    #[serde(rename = "yield")]
    pub yield_: Option<String>,
    pub time: Option<String>,
    pub author: Option<String>,
    pub description: Option<String>,
    pub source: Option<String>,
    #[serde(rename = "sourceUrl")]
    pub source_url: Option<String>,
    pub custom: Vec<(String, String)>,
}

#[derive(Serialize)]
pub struct MenuSection {
    pub name: Option<String>,
    pub lines: Vec<Vec<MenuSectionItem>>,
}

#[derive(Serialize, Clone)]
#[serde(tag = "type")]
pub enum MenuSectionItem {
    #[serde(rename = "text")]
    Text { value: String },
    #[serde(rename = "recipeReference")]
    RecipeReference {
        name: String,
        scale: Option<f64>,
        unit: Option<String>,
    },
    #[serde(rename = "ingredient")]
    Ingredient {
        name: String,
        quantity: Option<String>,
        unit: Option<String>,
    },
}

/// Format a cooklang `Value` into a human-readable string for quantities.
fn format_menu_value(value: &cooklang::Value) -> Option<String> {
    match value {
        cooklang::Value::Number(n) => {
            let v = n.value();
            if v == v.floor() {
                Some(format!("{}", v as i64))
            } else {
                Some(format!("{}", v))
            }
        }
        cooklang::Value::Range { start, end } => {
            let s = start.value();
            let e = end.value();
            Some(format!("{}-{}", s, e))
        }
        cooklang::Value::Text(t) => Some(t.to_string()),
    }
}

/// Parse a Cooklang menu file and return a menu-specific JSON structure.
#[napi]
pub fn parse_menu(input: String, scale: f64) -> napi::Result<String> {
    let parser = cooklang::CooklangParser::new(
        cooklang::Extensions::all(),
        Default::default(),
    );

    let result = parser.parse(&input);
    let report = result.report();

    let errors: Vec<DiagnosticInfo> = report
        .errors()
        .map(|e| DiagnosticInfo {
            message: e.message.to_string(),
            severity: "error".to_string(),
        })
        .collect();

    let warnings: Vec<DiagnosticInfo> = report
        .warnings()
        .map(|w| DiagnosticInfo {
            message: w.message.to_string(),
            severity: "warning".to_string(),
        })
        .collect();

    let recipe = match result.into_output() {
        Some(r) => r,
        None => {
            let menu_result = MenuParseResult {
                metadata: None,
                sections: Vec::new(),
                errors,
                warnings,
            };
            return serde_json::to_string(&menu_result)
                .map_err(|e| napi::Error::from_reason(e.to_string()));
        }
    };

    // Build sections from recipe content
    let mut sections: Vec<MenuSection> = Vec::new();

    for section in &recipe.sections {
        let section_name = section.name.clone();
        let mut lines: Vec<Vec<MenuSectionItem>> = Vec::new();

        for content in &section.content {
            if let cooklang::Content::Step(step) = content {
                let mut step_items: Vec<MenuSectionItem> = Vec::new();
                let mut current_text = String::new();

                for item in &step.items {
                    match item {
                        cooklang::Item::Text { value } => {
                            if value == "-" {
                                // Bullet marker — finalise current line and start a new one
                                if !current_text.is_empty() {
                                    step_items.push(MenuSectionItem::Text {
                                        value: current_text.clone(),
                                    });
                                    current_text.clear();
                                }
                                if !step_items.is_empty() {
                                    lines.push(step_items.clone());
                                    step_items.clear();
                                }
                            } else {
                                // Split on newlines; each newline flushes the current line
                                let parts: Vec<&str> = value.split('\n').collect();
                                for (i, part) in parts.iter().enumerate() {
                                    if i > 0 {
                                        if !current_text.is_empty() {
                                            step_items.push(MenuSectionItem::Text {
                                                value: current_text.clone(),
                                            });
                                            current_text.clear();
                                        }
                                        if !step_items.is_empty() {
                                            lines.push(step_items.clone());
                                            step_items.clear();
                                        }
                                    }
                                    if !part.is_empty() {
                                        current_text.push_str(part);
                                    }
                                }
                            }
                        }
                        cooklang::Item::Ingredient { index } => {
                            // Flush any accumulated text first
                            if !current_text.is_empty() {
                                step_items.push(MenuSectionItem::Text {
                                    value: current_text.clone(),
                                });
                                current_text.clear();
                            }

                            if let Some(ing) = recipe.ingredients.get(*index) {
                                if let Some(ref recipe_ref) = ing.reference {
                                    // Recipe reference — extract numeric scale from quantity
                                    let recipe_scale =
                                        ing.quantity.as_ref().and_then(|q| {
                                            match q.value() {
                                                cooklang::Value::Number(n) => Some(n.value()),
                                                _ => None,
                                            }
                                        });

                                    // Apply menu scaling to the recipe reference scale
                                    let final_scale = recipe_scale.map(|s| s * scale);

                                    let recipe_unit = ing
                                        .quantity
                                        .as_ref()
                                        .and_then(|q| q.unit().map(|u| u.to_string()));

                                    let name = if recipe_ref.components.is_empty() {
                                        recipe_ref.name.clone()
                                    } else {
                                        format!(
                                            "{}/{}",
                                            recipe_ref.components.join("/"),
                                            recipe_ref.name
                                        )
                                    };

                                    step_items.push(MenuSectionItem::RecipeReference {
                                        name,
                                        scale: final_scale,
                                        unit: recipe_unit,
                                    });
                                } else {
                                    // Regular ingredient
                                    let quantity = ing
                                        .quantity
                                        .as_ref()
                                        .and_then(|q| format_menu_value(q.value()));
                                    let unit = ing
                                        .quantity
                                        .as_ref()
                                        .and_then(|q| q.unit().map(|u| u.to_string()));

                                    step_items.push(MenuSectionItem::Ingredient {
                                        name: ing.name.to_string(),
                                        quantity,
                                        unit,
                                    });
                                }
                            }
                        }
                        // Cookware, timers, and other items are ignored in menu files
                        _ => {}
                    }
                }

                // Flush any remaining text and items as the final line of this step
                if !current_text.is_empty() {
                    step_items.push(MenuSectionItem::Text {
                        value: current_text,
                    });
                }
                if !step_items.is_empty() {
                    lines.push(step_items);
                }
            }
        }

        if !lines.is_empty() {
            sections.push(MenuSection {
                name: section_name,
                lines,
            });
        }
    }

    // Extract metadata
    let metadata = if recipe.metadata.map.is_empty() {
        None
    } else {
        let get_field = |key: &str| -> Option<String> {
            recipe.metadata.get(key).and_then(|v| {
                if let Some(s) = v.as_str() {
                    Some(s.to_string())
                } else if let Some(n) = v.as_i64() {
                    Some(n.to_string())
                } else {
                    v.as_f64().map(|f| {
                        if f == f.floor() {
                            format!("{}", f as i64)
                        } else {
                            format!("{}", f)
                        }
                    })
                }
            })
        };

        let mut custom: Vec<(String, String)> = Vec::new();
        for (key, value) in recipe.metadata.map_filtered() {
            // Skip keys that have dedicated fields above
            if let (Some(key_str), Some(val_str)) = (key.as_str(), value.as_str()) {
                custom.push((key_str.to_string(), val_str.to_string()));
            }
        }

        Some(MenuMetadata {
            servings: get_field("servings").or_else(|| get_field("serves")),
            yield_: get_field("yield"),
            time: get_field("time").or_else(|| get_field("duration")),
            author: get_field("author"),
            description: get_field("description"),
            source: get_field("source"),
            source_url: get_field("source.url"),
            custom,
        })
    };

    let menu_result = MenuParseResult {
        metadata,
        sections,
        errors,
        warnings,
    };

    serde_json::to_string(&menu_result)
        .map_err(|e| napi::Error::from_reason(e.to_string()))
}

#[napi]
pub struct LspServer {
    request_tx: mpsc::UnboundedSender<Vec<u8>>,
    response_rx: Arc<tokio::sync::Mutex<mpsc::UnboundedReceiver<Vec<u8>>>>,
    #[allow(dead_code)]
    runtime: Arc<tokio::runtime::Runtime>,
}

#[napi]
impl LspServer {
    #[napi(constructor)]
    pub fn new() -> napi::Result<Self> {
        let runtime = Arc::new(
            tokio::runtime::Runtime::new()
                .map_err(|e| napi::Error::from_reason(e.to_string()))?,
        );

        let (request_tx, mut request_rx) = mpsc::unbounded_channel::<Vec<u8>>();
        let (response_tx, response_rx) = mpsc::unbounded_channel::<Vec<u8>>();

        runtime.spawn(async move {
            // Create duplex pairs for LSP communication
            // server_read/server_write: the server reads input from server_read and writes output to server_write
            // client_write: we write Node.js messages into this, which the server reads from server_read
            // client_read: we read from this, which contains the server's output written to server_write
            let (client_read, server_write) = tokio::io::duplex(8192);
            let (server_read, mut client_write) = tokio::io::duplex(8192);

            // Forward Node.js messages to the server input
            tokio::spawn(async move {
                use tokio::io::AsyncWriteExt;
                while let Some(msg) = request_rx.recv().await {
                    if client_write.write_all(&msg).await.is_err() {
                        break;
                    }
                    if client_write.flush().await.is_err() {
                        break;
                    }
                }
            });

            // Read server output and forward to Node.js
            tokio::spawn(async move {
                use tokio::io::AsyncReadExt;
                let mut buf = vec![0u8; 65536];
                let mut client_read = client_read;
                loop {
                    match client_read.read(&mut buf).await {
                        Ok(0) => break,
                        Ok(n) => {
                            if response_tx.send(buf[..n].to_vec()).is_err() {
                                break;
                            }
                        }
                        Err(_) => break,
                    }
                }
            });

            // Start the LSP server
            let (service, socket) = tower_lsp::LspService::new(
                cooklang_language_server::Backend::new,
            );
            tower_lsp::Server::new(server_read, server_write, socket)
                .serve(service)
                .await;
        });

        Ok(LspServer {
            request_tx,
            response_rx: Arc::new(tokio::sync::Mutex::new(response_rx)),
            runtime,
        })
    }

    #[napi]
    pub fn send_message(&self, message: String) -> napi::Result<()> {
        self.request_tx
            .send(message.into_bytes())
            .map_err(|e| napi::Error::from_reason(e.to_string()))
    }

    /// Next chunk of raw server output, or `None` once the server has stopped.
    ///
    /// Returned as bytes, not a string: a chunk ends wherever the read
    /// happened to stop, which can be in the middle of a multi-byte UTF-8
    /// character. Decoding per chunk would fail on such a split and take the
    /// whole connection down; the caller reassembles complete messages first.
    #[napi]
    pub async fn receive_message(&self) -> napi::Result<Option<napi::bindgen_prelude::Buffer>> {
        let mut rx = self.response_rx.lock().await;
        Ok(rx.recv().await.map(Into::into))
    }
}

// ── CookCloud sync ───────────────────────────────────────────────────────────

/// Start a background sync task.
///
/// Creates a `SyncContext`, attaches a status listener, stores the context
/// globally (so `stop_sync` can cancel it), and spawns a tokio task that
/// calls `cooklang_sync_client::run_async`.
#[napi]
pub fn start_sync(
    recipes_dir: String,
    db_path: String,
    sync_endpoint: String,
    jwt: String,
    namespace_id: i32,
) -> napi::Result<()> {
    // Cancel any previous sync before starting a new one.
    let _ = stop_sync();

    let sync_context = cooklang_sync_client::SyncContext::new();

    // Wire up the status listener.
    let shared_state = get_sync_status_state();
    {
        let mut state = shared_state.lock().unwrap();
        state.status = "syncing".to_string();
        state.last_error = None;
    }
    let listener = Arc::new(NapiSyncStatusListener {
        state: shared_state,
    });
    sync_context.set_listener(listener);

    // Store context globally so `stop_sync` can reach it.
    {
        let mut global = SYNC_CONTEXT.lock().unwrap();
        *global = Some(Arc::clone(&sync_context));
    }

    // Spawn the async sync task on the napi tokio runtime.
    tokio::spawn(async move {
        let result = cooklang_sync_client::run_async(
            sync_context,
            &recipes_dir,
            &db_path,
            &sync_endpoint,
            &jwt,
            namespace_id,
            false, // download_only = false → bidirectional sync
        )
        .await;

        if let Err(e) = result {
            // `run_async` already reported this failure via the listener's
            // `on_complete` (and pushed it to the JS callback) before
            // returning it here. Re-apply the same classification (rather
            // than defaulting to "error") so a payment_required push above
            // isn't immediately clobbered — with no matching JS notification
            // — the next time `getSyncStatus` is polled.
            let shared_state = get_sync_status_state();
            let mut state = shared_state.lock().unwrap();
            state.apply_complete(false, Some(format!("{:?}", e)));
        }

        // Clear the global context when the task finishes.
        let mut global = SYNC_CONTEXT.lock().unwrap();
        *global = None;
    });

    Ok(())
}

/// Cancel a running sync operation.
///
/// Retrieves the global `SyncContext` and calls `cancel()` on it, which
/// triggers cancellation of all child tokens inside the sync client.
#[napi]
pub fn stop_sync() -> napi::Result<()> {
    let global = SYNC_CONTEXT.lock().unwrap();
    if let Some(ref ctx) = *global {
        ctx.cancel();
    }
    Ok(())
}

/// Return the current sync status as a JSON string.
///
/// The returned JSON has the shape:
/// ```json
/// { "status": "idle"|"syncing"|"indexing"|"downloading"|"uploading"|"error",
///   "lastError": "..." | null,
///   "lastSynced": "2025-01-01T00:00:00Z" | null }
/// ```
#[napi]
pub fn get_sync_status() -> napi::Result<String> {
    let shared_state = get_sync_status_state();
    let state = shared_state.lock().unwrap();

    let value = serde_json::json!({
        "status": state.status,
        "lastError": state.last_error,
        "lastSynced": state.last_synced,
    });

    serde_json::to_string(&value)
        .map_err(|e| napi::Error::from_reason(e.to_string()))
}

/// Register a JS callback that is invoked on every sync status change.
///
/// The callback receives a JSON string with the same shape as `getSyncStatus`.
/// Replaces any previously registered callback.
#[napi]
pub fn on_sync_status_changed(callback: napi::JsFunction) -> napi::Result<()> {
    let tsfn: ThreadsafeFunction<String, ErrorStrategy::Fatal> =
        callback.create_threadsafe_function(0, |ctx: napi::threadsafe_function::ThreadSafeCallContext<String>| {
            Ok(vec![ctx.env.create_string(&ctx.value)?])
        })?;
    let mut cb = SYNC_STATUS_CALLBACK.lock().unwrap();
    *cb = Some(tsfn);
    Ok(())
}

// ── Shopping list format (NAPI wrappers) ─────────────────────────────────────
// Thin JSON-bridge wrappers around helpers in `shopping_list` module.
// All functions are stateless; file I/O is performed by the TypeScript caller.

#[napi(js_name = "parseShoppingList")]
pub fn napi_parse_shopping_list(text: String) -> napi::Result<String> {
    let list = shopping_list::parse_list(&text)
        .map_err(|e| napi::Error::from_reason(format!("parse_shopping_list: {e}")))?;
    shopping_list::list_to_json(&list).map_err(napi::Error::from_reason)
}

#[napi(js_name = "writeShoppingList")]
pub fn napi_write_shopping_list(json: String) -> napi::Result<String> {
    let list = shopping_list::list_from_json(&json)
        .map_err(|e| napi::Error::from_reason(format!("writeShoppingList parse json: {e}")))?;
    shopping_list::write_list(&list)
        .map_err(|e| napi::Error::from_reason(format!("writeShoppingList: {e}")))
}

#[napi(js_name = "parseChecked")]
pub fn napi_parse_checked(text: String) -> napi::Result<String> {
    let entries = shopping_list::parse_checked_log(&text);
    serde_json::to_string(&entries)
        .map_err(|e| napi::Error::from_reason(e.to_string()))
}

#[napi(js_name = "writeCheckEntry")]
pub fn napi_write_check_entry(entry_json: String) -> napi::Result<String> {
    let entry: cooklang::shopping_list::CheckEntry = serde_json::from_str(&entry_json)
        .map_err(|e| napi::Error::from_reason(format!("writeCheckEntry parse json: {e}")))?;
    shopping_list::write_checked_entry(&entry)
        .map_err(|e| napi::Error::from_reason(format!("writeCheckEntry: {e}")))
}

#[napi(js_name = "checkedSet")]
pub fn napi_checked_set(entries_json: String) -> napi::Result<Vec<String>> {
    let entries: Vec<cooklang::shopping_list::CheckEntry> = serde_json::from_str(&entries_json)
        .map_err(|e| napi::Error::from_reason(format!("checkedSet parse json: {e}")))?;
    let set = shopping_list::checked_set_from_log(&entries);
    Ok(set.into_iter().collect())
}

/// Resolve a recipe by name (with or without extension) inside `base_dir` using
/// `cooklang-find`'s lookup rules (tries `.cook` then `.menu` when no extension).
/// Returns the file content, or `null` if no matching file is found.
#[napi(js_name = "findRecipe")]
pub fn napi_find_recipe(base_dir: String, name: String) -> napi::Result<Option<String>> {
    let base = Utf8PathBuf::from(base_dir);
    let recipe_name = Utf8PathBuf::from(name);
    match cooklang_find::get_recipe([base], recipe_name) {
        Ok(entry) => entry
            .content()
            .map(Some)
            .map_err(|e| napi::Error::from_reason(format!("findRecipe read: {e}"))),
        Err(cooklang_find::fetcher::FetchError::InvalidPath(_)) => Ok(None),
        Err(e) => Err(napi::Error::from_reason(format!("findRecipe: {e}"))),
    }
}

/// Resolve a recipe by name (with or without extension) inside `base_dir` using
/// `cooklang-find`'s lookup rules — the same rules `findRecipe` uses to read the
/// content, so a reference that renders in the preview resolves to the very file
/// the preview read. Returns the absolute path, or `null` if nothing matches.
///
/// Callers must not reconstruct this path themselves: `cooklang-find` decides the
/// search order, which extensions to try (`.cook` then `.menu`) and how a bare
/// name maps onto the tree, and those rules are not reproducible from a name.
#[napi(js_name = "findRecipePath")]
pub fn napi_find_recipe_path(base_dir: String, name: String) -> napi::Result<Option<String>> {
    let base = Utf8PathBuf::from(base_dir);
    let recipe_name = Utf8PathBuf::from(name);
    match cooklang_find::get_recipe([base], recipe_name) {
        Ok(entry) => Ok(entry.path().map(|path| path.to_string())),
        Err(cooklang_find::fetcher::FetchError::InvalidPath(_)) => Ok(None),
        Err(e) => Err(napi::Error::from_reason(format!("findRecipePath: {e}"))),
    }
}

/// Step images as `{ section: { step: path } }` with zero-indexed keys.
/// `Recipe.N.ext` belongs to section 0, which `Recipe.1.N.ext` shares; the
/// section's own image wins when both exist for a step.
fn step_images_json(images: &cooklang_find::StepImageCollection) -> serde_json::Value {
    let mut sections: std::collections::BTreeMap<usize, std::collections::BTreeMap<usize, &str>> =
        std::collections::BTreeMap::new();
    let linear = images.linear.iter().map(|(step, path)| (1, step, path));
    let sectioned = images
        .sectioned
        .iter()
        .flat_map(|(section, steps)| steps.iter().map(move |(step, path)| (*section, step, path)));
    for (section, step, path) in linear.chain(sectioned) {
        // File names count from one; a zero would name no step at all.
        if let (Some(section), Some(step)) = (section.checked_sub(1), step.checked_sub(1)) {
            sections.entry(section).or_default().insert(step, path);
        }
    }
    serde_json::json!(sections)
}

/// Title and step images for the recipe at `recipe_path`, discovered with
/// `cooklang-find`'s naming rules (the same ones CookCLI's web server uses).
///
/// Returns JSON `{ "title": string | null, "steps": { section: { step: path } } }`.
/// `title` is the raw value from metadata (which may be a URL or a relative path)
/// or an absolute path to a sibling file. `steps` keys are zero-indexed, with
/// section 0 holding the linear `Recipe.N.ext` form.
#[napi(js_name = "recipeImages")]
pub fn napi_recipe_images(recipe_path: String) -> napi::Result<String> {
    let path = Utf8PathBuf::from(recipe_path);
    let entry = cooklang_find::RecipeEntry::from_path(path)
        .map_err(|e| napi::Error::from_reason(format!("recipeImages: {e}")))?;
    let payload = serde_json::json!({
        "title": entry.title_image(),
        "steps": step_images_json(entry.step_images()),
    });
    serde_json::to_string(&payload)
        .map_err(|e| napi::Error::from_reason(format!("recipeImages serialize: {e}")))
}

/// Title image for recipe text that has no file on disk, such as a recipe a
/// plugin serves from its own file system, using `cooklang-find`'s
/// content-based entry. Only metadata (`image:`, `images:`, `picture:`,
/// `pictures:`) can name an image, and it comes back verbatim. Same JSON shape
/// as `recipeImages`; `steps` is always empty.
#[napi(js_name = "recipeImagesFromContent")]
pub fn napi_recipe_images_from_content(content: String) -> napi::Result<String> {
    let entry = cooklang_find::RecipeEntry::from_content(content, None)
        .map_err(|e| napi::Error::from_reason(format!("recipeImagesFromContent: {e}")))?;
    let payload = serde_json::json!({
        "title": entry.title_image(),
        "steps": step_images_json(entry.step_images()),
    });
    serde_json::to_string(&payload)
        .map_err(|e| napi::Error::from_reason(format!("recipeImagesFromContent serialize: {e}")))
}

#[napi(js_name = "compactChecked")]
pub fn napi_compact_checked(
    entries_json: String,
    current_ingredients: Vec<String>,
) -> napi::Result<String> {
    let entries: Vec<cooklang::shopping_list::CheckEntry> = serde_json::from_str(&entries_json)
        .map_err(|e| napi::Error::from_reason(format!("compactChecked parse json: {e}")))?;
    let refs: Vec<&str> = current_ingredients.iter().map(|s| s.as_str()).collect();
    let compacted = shopping_list::compact_checked_log(&entries, refs);
    serde_json::to_string(&compacted)
        .map_err(|e| napi::Error::from_reason(e.to_string()))
}

// ── Workspace tools (cookbot) ────────────────────────────────────────────────

/// One entry in the `search_recipes` result.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct RecipeSearchEntry {
    path: String,
    name: Option<String>,
    title: Option<String>,
    tags: Vec<String>,
    is_menu: bool,
    servings: Option<i64>,
}

impl RecipeSearchEntry {
    fn from_entry(entry: &cooklang_find::RecipeEntry) -> Option<Self> {
        let path = entry.path()?;
        Some(Self {
            path: path.to_string(),
            name: path.file_stem().map(str::to_string),
            title: entry.metadata().title().map(str::to_string),
            tags: entry.tags(),
            is_menu: entry.is_menu(),
            servings: entry.metadata().servings(),
        })
    }
}

/// Every `.cook` / `.menu` file under `base`, sorted by path. Files whose
/// content can't be read (e.g. iCloud placeholders) are skipped, mirroring
/// `cooklang_find::build_tree`. Unlike `build_tree` this never keys by recipe
/// title, so same-titled recipes in one folder are all reported.
fn list_all_recipes(base: &Utf8PathBuf) -> Result<Vec<RecipeSearchEntry>, String> {
    if !base.is_dir() {
        return Err(format!("not a directory: {base}"));
    }
    let mut entries = Vec::new();
    for pattern in ["**/*.cook", "**/*.menu"] {
        let paths = glob::glob(base.join(pattern).as_str()).map_err(|e| e.to_string())?;
        for path in paths.flatten() {
            let Ok(path) = Utf8PathBuf::from_path_buf(path) else {
                continue;
            };
            let Ok(entry) = cooklang_find::RecipeEntry::from_path(path) else {
                continue;
            };
            if let Some(entry) = RecipeSearchEntry::from_entry(&entry) {
                entries.push(entry);
            }
        }
    }
    entries.sort_by(|a, b| a.path.cmp(&b.path));
    Ok(entries)
}

fn search_recipes_blocking(
    base_dir: String,
    query: String,
) -> Result<Vec<RecipeSearchEntry>, String> {
    let base = Utf8PathBuf::from(base_dir);
    let query = query.trim();
    if query.is_empty() {
        return list_all_recipes(&base);
    }
    let found = cooklang_find::search(&base, query).map_err(|e| e.to_string())?;
    Ok(found
        .iter()
        .filter_map(RecipeSearchEntry::from_entry)
        .collect())
}

/// Search recipes under `base_dir` the way `cook search` does
/// (`cooklang_find::search`: filename + content term scoring over `.cook` and
/// `.menu`). A blank query lists every recipe, sorted by path.
///
/// Filesystem work runs on a blocking thread so the JS event loop is not stalled.
///
/// Returns JSON: `[{ path, name, title, tags, isMenu, servings }]`, best match first.
#[napi(js_name = "searchRecipes")]
pub async fn search_recipes(base_dir: String, query: String) -> napi::Result<String> {
    let entries = tokio::task::spawn_blocking(move || search_recipes_blocking(base_dir, query))
        .await
        .map_err(|e| napi::Error::from_reason(format!("searchRecipes: {e}")))?
        .map_err(|e| napi::Error::from_reason(format!("searchRecipes: {e}")))?;
    serde_json::to_string(&entries).map_err(|e| napi::Error::from_reason(e.to_string()))
}

/// A `search_recipes` entry plus the recipe's whole frontmatter.
#[derive(Serialize)]
struct RecipeMetadataEntry {
    #[serde(flatten)]
    entry: RecipeSearchEntry,
    /// The frontmatter as JSON; an empty object when there is none (or it
    /// holds something JSON cannot express, such as a non-string key).
    metadata: serde_json::Value,
}

fn search_recipes_filtered_blocking(
    base_dir: String,
    query: String,
    filter_json: String,
) -> Result<Vec<RecipeMetadataEntry>, String> {
    let base = Utf8PathBuf::from(base_dir);
    if !base.is_dir() {
        return Err(format!("not a directory: {base}"));
    }
    let filter = if filter_json.trim().is_empty() {
        cooklang_find::MetadataFilter::default()
    } else {
        cooklang_find::MetadataFilter::from_json(&filter_json)
            .map_err(|e| format!("invalid filter: {e}"))?
    };
    let found = cooklang_find::search_with_filter(&base, query.trim(), &filter)
        .map_err(|e| e.to_string())?;
    Ok(found
        .iter()
        .filter_map(|entry| {
            Some(RecipeMetadataEntry {
                metadata: serde_json::to_value(entry.metadata())
                    .unwrap_or_else(|_| serde_json::json!({})),
                entry: RecipeSearchEntry::from_entry(entry)?,
            })
        })
        .collect())
}

/// `searchRecipes` with a metadata filter, returning each match's frontmatter.
///
/// `filter_json` is `cooklang_find::MetadataFilter`'s JSON — `{ "where": { key:
/// condition }, "titleContains": string | string[] }` — and may be blank for
/// "no filter". Only frontmatter is read unless `query` is non-blank, so this
/// answers "which recipes have metadata X" for a whole library in one call,
/// without the caller opening a single file. A blank query lists matches
/// sorted by path; otherwise they come best match first, like `searchRecipes`.
///
/// Returns JSON: `[{ path, name, title, tags, isMenu, servings, metadata }]`.
#[napi(js_name = "searchRecipesFiltered")]
pub async fn search_recipes_filtered(
    base_dir: String,
    query: String,
    filter_json: String,
) -> napi::Result<String> {
    let entries = tokio::task::spawn_blocking(move || {
        search_recipes_filtered_blocking(base_dir, query, filter_json)
    })
    .await
    .map_err(|e| napi::Error::from_reason(format!("searchRecipesFiltered: {e}")))?
    .map_err(|e| napi::Error::from_reason(format!("searchRecipesFiltered: {e}")))?;
    serde_json::to_string(&entries).map_err(|e| napi::Error::from_reason(e.to_string()))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PantryItemJson {
    name: String,
    quantity: Option<String>,
    bought: Option<String>,
    expire: Option<String>,
    low: Option<String>,
    is_low: bool,
    /// The quantity parses to zero. No quantity at all means "have it".
    is_out_of_stock: bool,
    /// `expire` normalised to `YYYY-MM-DD`; null when absent or unparseable.
    expire_date: Option<String>,
    /// `bought` normalised to `YYYY-MM-DD`; null when absent or unparseable.
    bought_date: Option<String>,
}

impl PantryItemJson {
    fn from_item(item: &cooklang::pantry::PantryItem) -> Self {
        Self {
            name: item.name().to_string(),
            quantity: item.quantity().map(str::to_string),
            bought: item.bought().map(str::to_string),
            expire: item.expire().map(str::to_string),
            low: item.low().map(str::to_string),
            is_low: item.is_low(),
            is_out_of_stock: item.parsed_quantity().is_some_and(|(value, _)| value <= 0.0),
            expire_date: item.expire().and_then(pantry_file::normalise_pantry_date),
            bought_date: item.bought().and_then(pantry_file::normalise_pantry_date),
        }
    }
}

fn parse_pantry_conf(text: &str, caller: &str) -> napi::Result<cooklang::pantry::PantryConf> {
    let result = cooklang::pantry::parse_lenient(text);
    let errors: Vec<String> = result
        .report()
        .errors()
        .map(|e| e.message.to_string())
        .collect();
    match result.into_output() {
        Some(conf) => Ok(conf),
        None => Err(napi::Error::from_reason(format!(
            "{caller}: {}",
            if errors.is_empty() {
                "invalid pantry file".to_string()
            } else {
                errors.join("; ")
            }
        ))),
    }
}

/// Parse a `config/pantry.conf` (TOML) and return its sections and items.
///
/// Returns JSON: `{ sections: [{ name, items: [{ name, quantity, bought, expire, low, isLow,
///                  isOutOfStock, expireDate, boughtDate }] }],
///                  lowStock: [{ name, section, quantity, low }] }`.
#[napi(js_name = "parsePantry")]
pub fn parse_pantry(text: String) -> napi::Result<String> {
    let conf = parse_pantry_conf(&text, "parsePantry")?;
    let mut low_stock = Vec::new();
    let sections: Vec<serde_json::Value> = conf
        .sections
        .iter()
        .map(|(section, items)| {
            let items_json: Vec<PantryItemJson> = items
                .iter()
                .map(|item| {
                    let json = PantryItemJson::from_item(item);
                    if json.is_low {
                        low_stock.push(serde_json::json!({
                            "name": json.name,
                            "section": section,
                            "quantity": json.quantity,
                            "low": json.low,
                        }));
                    }
                    json
                })
                .collect();
            serde_json::json!({ "name": section, "items": items_json })
        })
        .collect();
    serde_json::to_string(&serde_json::json!({ "sections": sections, "lowStock": low_stock }))
        .map_err(|e| napi::Error::from_reason(e.to_string()))
}

/// Check which of `names` are in the pantry (case-insensitive, via
/// `PantryConf::find_ingredient`).
///
/// Returns JSON: `[{ name, inStock, section, quantity, isLow }]` in input order.
#[napi(js_name = "checkPantry")]
pub fn check_pantry(text: String, names: Vec<String>) -> napi::Result<String> {
    let conf = parse_pantry_conf(&text, "checkPantry")?;
    let results: Vec<serde_json::Value> = names
        .iter()
        .map(|name| match conf.find_ingredient(name) {
            Some((section, item)) => serde_json::json!({
                "name": name,
                "inStock": true,
                "section": section,
                "quantity": item.quantity(),
                "isLow": item.is_low(),
            }),
            None => serde_json::json!({
                "name": name,
                "inStock": false,
                "section": null,
                "quantity": null,
                "isLow": false,
            }),
        })
        .collect();
    serde_json::to_string(&results).map_err(|e| napi::Error::from_reason(e.to_string()))
}

/// Apply one edit to a `config/pantry.conf` text and return the new text,
/// preserving comments and formatting (see `pantry_file`).
///
/// `edit_json`: `{ op: "add", section, name, quantity?, bought?, expire?, low? }`
/// | `{ op: "update", section, name, fields: { quantity?, bought?, expire?, low? } }`
/// (an empty string clears that attribute) | `{ op: "remove", section, name }`.
#[napi(js_name = "editPantry")]
pub fn edit_pantry(text: String, edit_json: String) -> napi::Result<String> {
    let edit: pantry_file::PantryEdit = serde_json::from_str(&edit_json)
        .map_err(|e| napi::Error::from_reason(format!("editPantry: invalid edit: {e}")))?;
    pantry_file::apply_edit(&text, &edit)
        .map_err(|message| napi::Error::from_reason(format!("editPantry: {message}")))
}

/// Configuration accepted by `render_report`, mirroring cooklang_reports::Config.
/// All path fields are OS filesystem paths (the Theia backend converts URIs
/// before calling into the addon).
#[derive(serde::Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct ReportConfig {
    scale: Option<f64>,
    base_path: Option<String>,
    aisle_path: Option<String>,
    pantry_path: Option<String>,
    datastore_path: Option<String>,
    // Consumed only under `cfg(feature = "nutrition")`; always deserialized so
    // the TS layer sends an identical config shape regardless of build features.
    nutrition_api_url: Option<String>,
    nutrition_token: Option<String>,
    // True when the source is a `.menu` plan. Under `nutrition` the plan is
    // expanded (recipe refs -> ingredients) and exposed as `plan.*` template
    // context; the menu source itself is not rendered as a recipe.
    is_menu: Option<bool>,
    // Recipe sources staged in the chat but not yet saved (filesystem path ->
    // content). A `.menu` plan expands these instead of reading disk, so a
    // plan and the new recipes it links to can be measured before applying.
    staged_recipes: Option<std::collections::HashMap<String, String>>,
}

/// Process-wide nutrition client, keyed by (API url, auth token).
///
/// The client is built with `.cached()`, so it memoises category membership
/// and per-ingredient nutrition lookups (plus reference-intake tables) for the
/// lifetime of the process. Preview badges re-render on every edit, and the
/// same ingredients recur across renders, so sharing the client turns repeat
/// renders into cache hits instead of dozens of HTTP round trips. The cached
/// client (and everything it memoised) is dropped when the url or token
/// changes, e.g. on login/logout or a different API endpoint.
#[cfg(feature = "nutrition")]
type NutritionClientSlot =
    std::sync::Mutex<Option<(String, String, Arc<cookmd_nutrition_client::Client>)>>;

#[cfg(feature = "nutrition")]
static NUTRITION_CLIENT: std::sync::OnceLock<NutritionClientSlot> = std::sync::OnceLock::new();

/// Return the shared nutrition client for `url` + `token`, building (and
/// replacing the previous one) when either differs from the cached pair.
/// An empty `token` means no `Authorization` header.
#[cfg(feature = "nutrition")]
fn nutrition_client(url: &str, token: &str) -> Arc<cookmd_nutrition_client::Client> {
    nutrition_client_in(NUTRITION_CLIENT.get_or_init(|| std::sync::Mutex::new(None)), url, token)
}

/// `nutrition_client` against an explicit slot, so tests can exercise the
/// reuse/replace logic without racing other tests on the global slot.
#[cfg(feature = "nutrition")]
fn nutrition_client_in(
    slot: &NutritionClientSlot,
    url: &str,
    token: &str,
) -> Arc<cookmd_nutrition_client::Client> {
    // A poisoned lock only means another render panicked mid-swap; the slot
    // itself is still a valid Option, so keep using it.
    let mut guard = slot.lock().unwrap_or_else(|e| e.into_inner());
    if let Some((cached_url, cached_token, client)) = guard.as_ref() {
        if cached_url == url && cached_token == token {
            return client.clone();
        }
    }
    let mut client = cookmd_nutrition_client::Client::new(url).cached();
    if !token.is_empty() {
        client = client.with_auth_token(token);
    }
    let client = Arc::new(client);
    *guard = Some((url.to_string(), token.to_string(), client.clone()));
    client
}

/// Render a Jinja2 report template against a recipe via cooklang-reports
/// (the same engine cookcli's `cook report` uses).
///
/// Synchronous: blocks the calling (JS main) thread, including any nutrition
/// HTTP calls the template makes. Kept for backward compatibility; prefer
/// `renderReportAsync`.
///
/// Returns JSON: `{"output": "..."}` on success or `{"error": "..."}` on failure.
#[napi]
pub fn render_report(recipe: String, template: String, config_json: String) -> String {
    render_report_impl(&recipe, &template, &config_json)
}

/// Libuv-threadpool task behind `renderReportAsync`. `reqwest::blocking`
/// (used by the nutrition client) is fine here: this is a plain worker thread,
/// not a tokio runtime thread.
pub struct RenderReportTask {
    recipe: String,
    template: String,
    config_json: String,
}

impl napi::Task for RenderReportTask {
    type Output = String;
    type JsValue = String;

    fn compute(&mut self) -> napi::Result<String> {
        Ok(render_report_impl(&self.recipe, &self.template, &self.config_json))
    }

    fn resolve(&mut self, _env: napi::Env, output: String) -> napi::Result<String> {
        Ok(output)
    }
}

/// Async variant of `render_report`: renders on the libuv threadpool so
/// template work and nutrition HTTP calls never block the Node event loop.
/// Resolves to the same JSON as `renderReport`.
#[napi(js_name = "renderReportAsync", ts_return_type = "Promise<string>")]
pub fn render_report_async(
    recipe: String,
    template: String,
    config_json: String,
) -> napi::bindgen_prelude::AsyncTask<RenderReportTask> {
    napi::bindgen_prelude::AsyncTask::new(RenderReportTask { recipe, template, config_json })
}

fn render_report_impl(recipe: &str, template: &str, config_json: &str) -> String {
    catch_render(|| render_report_body(recipe, template, config_json))
}

/// Run a render, turning a panic (in the report engine, the nutrition client
/// or a template function) into the `{"error": ...}` contract. napi does not
/// catch panics in `Task::compute` or sync exports, so an uncaught one would
/// abort the whole backend process.
fn catch_render<F: FnOnce() -> String>(render: F) -> String {
    match std::panic::catch_unwind(std::panic::AssertUnwindSafe(render)) {
        Ok(json) => json,
        Err(payload) => {
            let message = payload
                .downcast_ref::<&str>()
                .map(|s| s.to_string())
                .or_else(|| payload.downcast_ref::<String>().cloned())
                .unwrap_or_else(|| "unknown panic".to_string());
            serde_json::json!({ "error": format!("internal error: {message}") }).to_string()
        }
    }
}

/// Remove duplicates, keeping first-seen order.
#[cfg(feature = "nutrition")]
fn dedup_names(names: &mut Vec<String>) {
    let mut seen = std::collections::HashSet::new();
    names.retain(|n| seen.insert(n.clone()));
}

/// Ingredient names exactly as `is_in_category(ingredient, ...)` receives them:
/// the ingredient's `name` field (not alias/display name). Deduplicated.
#[cfg(feature = "nutrition")]
fn unique_names<'a>(names: impl IntoIterator<Item = &'a str>) -> Vec<String> {
    let mut out: Vec<String> = names.into_iter().map(str::to_string).collect();
    dedup_names(&mut out);
    out
}

/// Names of the ingredients in the `ingredients` list a recipe template sees.
/// Unparseable source yields nothing (the render reports the error itself).
#[cfg(feature = "nutrition")]
fn recipe_ingredient_names(source: &str) -> Vec<String> {
    match cooklang_reports::parser::get_parser()
        .parse(source)
        .into_output()
    {
        Some(recipe) => unique_names(recipe.ingredients.iter().map(|i| i.name.as_str())),
        None => Vec::new(),
    }
}

/// Names of every ingredient in an expanded `.menu` plan (plan-wide, per-day
/// and per-recipe lists, which already include nested recipe references).
#[cfg(feature = "nutrition")]
fn plan_ingredient_names(plan: &cooklang_reports_nutrition::plan::Plan) -> Vec<String> {
    let all = plan.all_ingredients.iter();
    let days = plan.days.iter().flat_map(|d| {
        d.ingredients.iter().chain(
            d.meals
                .iter()
                .flat_map(|m| m.recipes.iter().flat_map(|r| r.ingredients.iter())),
        )
    });
    unique_names(all.chain(days).map(|i| i.name.as_str()))
}

fn render_report_body(recipe: &str, template: &str, config_json: &str) -> String {
    // A malformed config silently degrades to defaults (no base path, no
    // nutrition wiring); log it so a bad config surfaces in the addon's stderr
    // rather than as a confusing downstream "extension not registered" error.
    let cfg: ReportConfig = serde_json::from_str(config_json).unwrap_or_else(|e| {
        eprintln!("[cooklang-native] invalid report config JSON, using defaults: {e}");
        ReportConfig::default()
    });
    let base_path = cfg.base_path.clone();
    let mut builder = cooklang_reports::config::Config::builder();
    builder.scale(cfg.scale.unwrap_or(1.0));
    if let Some(p) = cfg.base_path {
        builder.base_path(p);
    }
    if let Some(p) = cfg.aisle_path {
        builder.aisle_path(p);
    }
    if let Some(p) = cfg.pantry_path {
        builder.pantry_path(p);
    }
    if let Some(p) = cfg.datastore_path {
        builder.datastore_path(p);
    }
    let config = builder.build();
    // The shared (cached) client, kept so category lookups can be prefetched in
    // one batch before the template runs. `None` when nutrition is not wired.
    #[cfg(feature = "nutrition")]
    let mut prefetch_client: Option<Arc<cookmd_nutrition_client::Client>> = None;
    #[cfg(feature = "nutrition")]
    let mut config = match cfg.nutrition_api_url {
        Some(url) => {
            let client = nutrition_client(&url, cfg.nutrition_token.as_deref().unwrap_or(""));
            prefetch_client = Some(client.clone());
            let ext = cooklang_reports_nutrition::NutritionExtension::new(client);
            config.with_extension(ext)
        }
        None => config,
    };
    #[cfg(feature = "nutrition")]
    let mut prefetch_names = prefetch_client
        .as_ref()
        .map(|_| recipe_ingredient_names(recipe));
    // `.menu` plans additionally get `plan.*` context (recipe refs expanded
    // into days/meals/ingredients, dangling refs surfaced). The menu source
    // still renders as a recipe, so templates built on the recipe-shaped
    // `ingredients` (e.g. shopping lists via get_ingredient_list) keep
    // working; plan-aware templates check `plan is defined`. Without the
    // nutrition feature the menu renders as a plain recipe, as before.
    #[cfg(feature = "nutrition")]
    if cfg.is_menu == Some(true) {
        let base = base_path.clone().unwrap_or_else(|| ".".to_string());
        let overrides: std::collections::HashMap<std::path::PathBuf, String> = cfg
            .staged_recipes
            .unwrap_or_default()
            .into_iter()
            .map(|(path, src)| (std::path::PathBuf::from(path), src))
            .collect();
        let plan = match cooklang_reports_nutrition::plan::build_plan_from_source_with_overrides(
            recipe,
            std::path::Path::new(&base),
            None,
            &overrides,
        ) {
            Ok(p) => p,
            Err(e) => {
                return serde_json::json!({ "error": format!("plan error: {e}") }).to_string()
            }
        };
        if let Some(names) = prefetch_names.as_mut() {
            names.extend(plan_ingredient_names(&plan));
            dedup_names(names);
        }
        match serde_json::to_value(&plan) {
            Ok(v) => config = config.with_context("plan", v),
            Err(e) => {
                return serde_json::json!({ "error": format!("plan serialize error: {e}") })
                    .to_string();
            }
        }
    }
    // One batched category lookup for every ingredient the template can ask
    // about. Errors are ignored: rendering falls back to the lazy per-ingredient
    // path, which surfaces any real failure itself.
    #[cfg(feature = "nutrition")]
    if let (Some(client), Some(names)) = (&prefetch_client, &prefetch_names) {
        if !names.is_empty() {
            let _ = client.prefetch_categories(names);
        }
    }
    #[cfg(not(feature = "nutrition"))]
    let _ = &base_path;
    match cooklang_reports::render_template_with_config(recipe, template, &config) {
        Ok(output) => serde_json::json!({ "output": output }).to_string(),
        Err(err) => serde_json::json!({ "error": err.format_with_source() }).to_string(),
    }
}

#[cfg(test)]
mod parse_title_tests {
    use super::*;

    fn title_of(input: &str) -> serde_json::Value {
        let json: serde_json::Value = serde_json::from_str(&parse(input.to_string()).unwrap()).unwrap();
        json["title"].clone()
    }

    #[test]
    fn reads_the_title_key() {
        assert_eq!(title_of("---\ntitle: Pain de campagne\n---\nMix @flour{500%g}.\n"), "Pain de campagne");
    }

    #[test]
    fn title_wins_over_legacy_name() {
        assert_eq!(title_of("---\nname: Old\ntitle: New\n---\nMix @flour{500%g}.\n"), "New");
    }

    #[test]
    fn falls_back_to_legacy_name() {
        assert_eq!(title_of("---\nname: Country Loaf\n---\nMix @flour{500%g}.\n"), "Country Loaf");
    }

    #[test]
    fn is_null_without_a_title() {
        assert!(title_of("Mix @flour{500%g}.\n").is_null());
        assert!(title_of("---\ntitle: '  '\n---\nMix @flour{500%g}.\n").is_null());
    }
}

#[cfg(test)]
mod render_report_tests {
    #[test]
    fn renders_ingredients_template() {
        let recipe = "Mix @eggs{3} with @flour{125%g}.";
        let template = "{% for i in ingredients %}{{ i.name }};{% endfor %}";
        let result = super::render_report(recipe.into(), template.into(), "{}".into());
        let v: serde_json::Value = serde_json::from_str(&result).unwrap();
        let output = v["output"].as_str().expect("expected output, not error");
        assert!(output.contains("eggs;"), "output was: {output}");
        assert!(output.contains("flour;"), "output was: {output}");
    }

    #[test]
    fn applies_scale_from_config() {
        let recipe = "Mix @eggs{2}.";
        let template = "{{ scale }}";
        let result = super::render_report(recipe.into(), template.into(), r#"{"scale": 2}"#.into());
        let v: serde_json::Value = serde_json::from_str(&result).unwrap();
        assert_eq!(v["output"].as_str().unwrap(), "2.0");
    }

    #[test]
    fn returns_error_for_bad_template() {
        let result = super::render_report("Mix @eggs{1}.".into(), "{% for %}".into(), "{}".into());
        let v: serde_json::Value = serde_json::from_str(&result).unwrap();
        assert!(!v["error"].as_str().unwrap().is_empty());
    }

    #[test]
    fn async_task_compute_matches_sync_render() {
        use napi::Task;
        let recipe = "Mix @eggs{3} with @flour{125%g}.";
        let template = "{% for i in ingredients %}{{ i.name }};{% endfor %}{{ scale }}";
        let config = r#"{"scale": 2}"#;
        let sync = super::render_report(recipe.into(), template.into(), config.into());
        let mut task = super::RenderReportTask {
            recipe: recipe.into(),
            template: template.into(),
            config_json: config.into(),
        };
        assert_eq!(task.compute().unwrap(), sync);
    }

    #[test]
    fn a_render_panic_becomes_an_error_payload() {
        let out = super::catch_render(|| -> String { panic!("boom") });
        let v: serde_json::Value = serde_json::from_str(&out).expect("must return valid JSON");
        let error = v["error"].as_str().expect("expected an error payload");
        assert!(error.starts_with("internal error: "), "error was: {error}");
        assert!(error.contains("boom"), "error was: {error}");
        let formatted = super::catch_render(|| -> String { panic!("boom {}", 42) });
        assert!(formatted.contains("boom 42"), "String payloads keep their message: {formatted}");
        let opaque = super::catch_render(|| -> String { std::panic::panic_any(7u8) });
        assert!(opaque.contains("unknown panic"), "got: {opaque}");
    }

    #[test]
    fn returns_json_for_unparsable_recipe() {
        let garbage = "@{unclosed [- broken >> nonsense";
        let result = super::render_report(garbage.into(), "{{ scale }}".into(), "{}".into());
        let v: serde_json::Value = serde_json::from_str(&result).expect("must return valid JSON");
        assert!(v.get("output").is_some() || v.get("error").is_some());
    }
}

#[cfg(test)]
mod nutrition_wiring_tests {
    // A template that calls nutrition_for. When the nutrition feature is OFF the
    // function is unregistered (render errors with "unknown"); when ON the
    // extension is registered and attempts a call to the configured URL.
    const NUTRITION_TEMPLATE: &str =
        "{{ nutrition_for(ingredient='salmon', amount=100, unit='g').kcal }}";
    const RECIPE: &str = "Add @salmon{100%g}.";

    #[cfg(not(feature = "nutrition"))]
    #[test]
    fn feature_off_nutrition_for_is_unregistered() {
        let cfg = r#"{"nutritionApiUrl":"http://127.0.0.1:9"}"#;
        let out = super::render_report(RECIPE.into(), NUTRITION_TEMPLATE.into(), cfg.into());
        assert!(out.contains("\"error\""), "expected an error payload, got: {out}");
        assert!(out.contains("nutrition_for"), "error should mention the unknown function: {out}");
    }

    #[cfg(feature = "nutrition")]
    #[test]
    fn feature_on_registers_extension_and_attempts_call() {
        // Point at a closed port so the call fails fast with a transport error,
        // proving the extension was registered and invoked.
        let cfg = r#"{"nutritionApiUrl":"http://127.0.0.1:9","nutritionToken":"tok"}"#;
        let out = super::render_report(RECIPE.into(), NUTRITION_TEMPLATE.into(), cfg.into());
        assert!(out.contains("\"error\""), "expected an error payload, got: {out}");
        assert!(!out.contains("unknown"), "function should be registered: {out}");
    }

    #[cfg(feature = "nutrition")]
    #[test]
    fn menu_plan_expands_staged_recipes_that_are_not_on_disk() {
        // CookBot stages a plan plus the new recipe it links to; the plan must
        // expand the staged recipe rather than report it missing.
        let menu = "= Day 1 =\n\nDinner:\n\n@./Main/Steak{2}\n\n@yogurt{150%g}\n";
        let template =
            "{{ plan.all_ingredients | map(attribute='name') | join(',') }}|{{ plan.missing_recipes | length }}";
        let cfg = serde_json::json!({
            "isMenu": true,
            "basePath": "/nonexistent-ws",
            "stagedRecipes": { "/nonexistent-ws/Main/Steak.cook": "Sear @skirt steak{300%g}.\n" },
        });
        let out = super::render_report(menu.into(), template.into(), cfg.to_string());
        let v: serde_json::Value = serde_json::from_str(&out).unwrap();
        // Loose menu ingredients come first in a day, then expanded recipes.
        assert_eq!(v["output"], "yogurt,skirt steak|0", "got: {out}");
    }

    #[cfg(feature = "nutrition")]
    #[test]
    fn nutrition_client_is_shared_per_url_and_token() {
        use std::sync::Arc;
        // A local slot: the global one is shared with other (parallel) tests.
        let slot: super::NutritionClientSlot = std::sync::Mutex::new(None);
        let url = "http://127.0.0.1:9";
        let a = super::nutrition_client_in(&slot, url, "tok-a");
        let a_again = super::nutrition_client_in(&slot, url, "tok-a");
        assert!(Arc::ptr_eq(&a, &a_again), "same url+token must reuse the client");
        let b = super::nutrition_client_in(&slot, url, "tok-b");
        assert!(!Arc::ptr_eq(&a, &b), "a token change must build a new client");
        let b_again = super::nutrition_client_in(&slot, url, "tok-b");
        assert!(Arc::ptr_eq(&b, &b_again), "the replacement is cached in turn");
        let other_url = super::nutrition_client_in(&slot, "http://127.0.0.1:10", "tok-b");
        assert!(!Arc::ptr_eq(&b, &other_url), "a url change must build a new client");
    }
}

#[cfg(test)]
mod workspace_tools_tests {
    use super::*;

    /// Temporary workspace directory, removed on drop (also when a test panics).
    struct TempWs(std::path::PathBuf);
    #[cfg(feature = "nutrition")]
    #[test]
    fn recipe_names_are_deduplicated_in_first_seen_order() {
        let src = "Mix @eggs{2} and @flour{100%g}, then more @eggs{1}. Add @salt.\n";
        assert_eq!(
            super::recipe_ingredient_names(src),
            ["eggs", "flour", "salt"]
        );
    }

    #[cfg(feature = "nutrition")]
    #[test]
    fn recipe_names_match_what_the_template_parser_calls_the_name() {
        // Same canonical parser as the render, so the name field is identical
        // to what `is_in_category(ingredient, ..)` receives (no alias handling).
        let src = "Add @Parmesan|cheese{30%g}.\n";
        assert_eq!(super::recipe_ingredient_names(src), ["Parmesan|cheese"]);
    }

    #[cfg(feature = "nutrition")]
    #[test]
    fn recipe_names_include_recipe_references_as_ingredients() {
        // References are ingredients in the `ingredients` list the template
        // iterates; their expansion (get_ingredient_list) stays on the lazy path.
        let src = "Top with @./Sauces/Pesto{2} and @basil{5%g}.\n";
        let names = super::recipe_ingredient_names(src);
        assert_eq!(names.len(), 2, "got: {names:?}");
        assert!(names.contains(&"basil".to_string()));
    }

    #[cfg(feature = "nutrition")]
    #[test]
    fn recipe_without_ingredients_yields_no_names() {
        assert!(super::recipe_ingredient_names("Just stir.\n").is_empty());
    }

    #[cfg(feature = "nutrition")]
    #[test]
    fn menu_plan_names_cover_loose_and_nested_recipe_ingredients() {
        let menu = "= Day 1 =\n\nDinner:\n\n@./Main/Steak{2}\n\n@yogurt{150%g}\n\n= Day 2 =\n\nLunch:\n\n@./Main/Steak{1}\n";
        let mut overrides = std::collections::HashMap::new();
        overrides.insert(
            std::path::PathBuf::from("/nonexistent-ws/Main/Steak.cook"),
            "Sear @skirt steak{300%g} with @yogurt{10%g}.\n".to_string(),
        );
        let plan = cooklang_reports_nutrition::plan::build_plan_from_source_with_overrides(
            menu,
            std::path::Path::new("/nonexistent-ws"),
            None,
            &overrides,
        )
        .unwrap();
        let mut names = super::plan_ingredient_names(&plan);
        names.sort();
        assert_eq!(names, ["skirt steak", "yogurt"]);
    }

    /// Minimal keep-alive HTTP server standing in for the nutrition service.
    /// Returns its base URL and a shared log of "METHOD path" request lines.
    #[cfg(feature = "nutrition")]
    fn mock_nutrition_service() -> (String, std::sync::Arc<std::sync::Mutex<Vec<String>>>) {
        use std::io::{BufRead, BufReader, Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let log = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let seen = log.clone();
        std::thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                let seen = seen.clone();
                std::thread::spawn(move || {
                    let mut writer = stream.try_clone().unwrap();
                    let mut reader = BufReader::new(stream);
                    loop {
                        let mut request_line = String::new();
                        if reader.read_line(&mut request_line).unwrap_or(0) == 0 {
                            return;
                        }
                        let mut content_length = 0usize;
                        loop {
                            let mut header = String::new();
                            reader.read_line(&mut header).unwrap();
                            if header.trim().is_empty() {
                                break;
                            }
                            if let Some(v) =
                                header.to_ascii_lowercase().strip_prefix("content-length:")
                            {
                                content_length = v.trim().parse().unwrap();
                            }
                        }
                        let mut body = vec![0u8; content_length];
                        reader.read_exact(&mut body).unwrap();
                        let mut parts = request_line.split_whitespace();
                        let (method, path) = (parts.next().unwrap(), parts.next().unwrap());
                        seen.lock().unwrap().push(format!("{method} {path}"));
                        let payload = match (method, path) {
                            ("GET", "/categories") => serde_json::json!({
                                "categories": [{"slug": "fish"}, {"slug": "meat"}, {"slug": "dairy"}, {"slug": "gluten"}]
                            }),
                            ("POST", "/categories/classify") => {
                                let req: serde_json::Value = serde_json::from_slice(&body).unwrap();
                                let results: serde_json::Map<String, serde_json::Value> = req
                                    ["ingredients"]
                                    .as_array()
                                    .unwrap()
                                    .iter()
                                    .map(|n| {
                                        let name = n.as_str().unwrap();
                                        let cats = match name {
                                            "salmon" => serde_json::json!(["fish"]),
                                            "flour" => serde_json::json!(["gluten"]),
                                            _ => serde_json::json!([]),
                                        };
                                        (name.to_string(), cats)
                                    })
                                    .collect();
                                serde_json::json!({ "results": results })
                            }
                            _ => serde_json::json!({}),
                        };
                        let body = payload.to_string();
                        let _ = write!(
                            writer,
                            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: keep-alive\r\n\r\n{}",
                            body.len(),
                            body
                        );
                    }
                });
            }
        });
        (url, log)
    }

    #[cfg(feature = "nutrition")]
    #[test]
    fn report_render_prefetches_categories_in_one_batch() {
        let (url, log) = mock_nutrition_service();
        let recipe =
            "Cook @salmon{200%g} with @flour{50%g}, @eggs{2} and @butter{20%g}; more @salmon{1}.";
        let template = "{% for i in ingredients %}{{ i.name }}:{% for s in ['fish','meat','dairy','gluten'] %}{{ 1 if is_in_category(i, s) else 0 }}{% endfor %};{% endfor %}";
        let cfg = serde_json::json!({ "nutritionApiUrl": url, "nutritionToken": "tok" });
        let out = super::render_report(recipe.into(), template.into(), cfg.to_string());
        let v: serde_json::Value = serde_json::from_str(&out).unwrap();
        let output = v["output"]
            .as_str()
            .unwrap_or_else(|| panic!("expected output: {out}"));
        assert!(output.contains("salmon:1000;"), "got: {output}");
        assert!(output.contains("flour:0001;"), "got: {output}");
        assert!(output.contains("eggs:0000;"), "got: {output}");
        let requests = log.lock().unwrap().clone();
        assert_eq!(
            requests,
            ["GET /categories", "POST /categories/classify"],
            "expected one categories + one classify request, got: {requests:?}"
        );
    }


    impl TempWs {
        fn write(&self, rel: &str, content: &str) {
            let path = self.0.join(rel);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, content).unwrap();
        }

        fn base_dir(&self) -> String {
            self.0.to_string_lossy().to_string()
        }
    }

    impl Drop for TempWs {
        fn drop(&mut self) {
            std::fs::remove_dir_all(&self.0).ok();
        }
    }

    fn temp_workspace() -> TempWs {
        // pid + counter + time: tests run in parallel and the macOS clock is
        // coarse enough for two of them to observe the same nanosecond.
        static COUNTER: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
        let dir = std::env::temp_dir().join(format!(
            "cooklang-native-ws-{}-{}-{}",
            std::process::id(),
            COUNTER.fetch_add(1, std::sync::atomic::Ordering::Relaxed),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let ws = TempWs(dir);
        ws.write(
            "Dinner/Salmon Bowl.cook",
            "---\ntitle: Salmon Rice Bowl\ntags: [fish, quick]\nservings: 2\n---\nBake @salmon{200%g} and serve on @rice{1%cup}.\n",
        );
        ws.write(
            "Pancakes.cook",
            "---\ntags: breakfast, sweet\n---\nMix @flour{200%g} and @milk{300%ml}.\n",
        );
        ws.write("Week.menu", "= Monday\n@./Pancakes{2}\n");
        ws
    }

    #[test]
    fn find_recipe_path_resolves_a_top_level_recipe_by_bare_name() {
        let ws = temp_workspace();
        let path = napi_find_recipe_path(ws.base_dir(), "Pancakes".to_string()).unwrap();
        assert!(
            path.as_deref().is_some_and(|p| p.ends_with("Pancakes.cook")),
            "expected Pancakes.cook, got {path:?}"
        );
    }

    #[test]
    fn find_recipe_path_resolves_a_recipe_in_a_subdirectory() {
        // The case the preview widgets got wrong by resolving against the
        // workspace root: the reference names a nested recipe.
        let ws = temp_workspace();
        let path = napi_find_recipe_path(ws.base_dir(), "Dinner/Salmon Bowl".to_string()).unwrap();
        assert!(
            path.as_deref()
                .is_some_and(|p| p.ends_with("Dinner/Salmon Bowl.cook")),
            "expected Dinner/Salmon Bowl.cook, got {path:?}"
        );
    }

    #[test]
    fn find_recipe_path_resolves_a_menu_not_just_cook() {
        // A hardcoded `+ '.cook'` in the caller can never reach this file.
        let ws = temp_workspace();
        let path = napi_find_recipe_path(ws.base_dir(), "Week".to_string()).unwrap();
        assert!(
            path.as_deref().is_some_and(|p| p.ends_with("Week.menu")),
            "expected Week.menu, got {path:?}"
        );
    }

    #[test]
    fn find_recipe_path_returns_none_for_a_missing_recipe() {
        let ws = temp_workspace();
        let path = napi_find_recipe_path(ws.base_dir(), "No Such Recipe".to_string()).unwrap();
        assert_eq!(path, None);
    }

    #[test]
    fn find_recipe_path_agrees_with_find_recipe() {
        // The path and the content must come from the same file, or the preview
        // would render one recipe and navigate to another.
        let ws = temp_workspace();
        let path = napi_find_recipe_path(ws.base_dir(), "Pancakes".to_string())
            .unwrap()
            .expect("path");
        let content = napi_find_recipe(ws.base_dir(), "Pancakes".to_string())
            .unwrap()
            .expect("content");
        assert_eq!(std::fs::read_to_string(&path).unwrap(), content);
    }

    fn search(ws: &TempWs, query: &str) -> Vec<serde_json::Value> {
        let json = tokio::runtime::Runtime::new()
            .unwrap()
            .block_on(search_recipes(ws.base_dir(), query.to_string()))
            .unwrap();
        serde_json::from_str(&json).unwrap()
    }

    fn search_filtered(ws: &TempWs, query: &str, filter: &str) -> serde_json::Value {
        let json = tokio::runtime::Runtime::new()
            .unwrap()
            .block_on(search_recipes_filtered(
                ws.base_dir(),
                query.to_string(),
                filter.to_string(),
            ))
            .unwrap();
        serde_json::from_str(&json).unwrap()
    }

    fn paths_of(entries: &serde_json::Value) -> Vec<String> {
        entries
            .as_array()
            .unwrap()
            .iter()
            .map(|e| {
                let path = e["path"].as_str().unwrap();
                path.rsplit('/').next().unwrap().to_string()
            })
            .collect()
    }

    #[test]
    fn search_recipes_filtered_matches_on_frontmatter_and_returns_it() {
        let ws = temp_workspace();
        ws.write(
            "Bulgogi.cook",
            "---\nsource:\n  url: https://www.koreanbapsang.com/bulgogi\ncuisine: Korean\n---\nGrill @beef{500%g}.\n",
        );

        let found = search_filtered(
            &ws,
            "",
            r#"{"where": {"source": {"contains": "KoreanBapsang"}, "tags": {"missing": "Korean"}}}"#,
        );

        assert_eq!(paths_of(&found), ["Bulgogi.cook"]);
        assert_eq!(found[0]["metadata"]["cuisine"], "Korean");
        assert_eq!(
            found[0]["metadata"]["source"]["url"],
            "https://www.koreanbapsang.com/bulgogi"
        );
        assert_eq!(found[0]["isMenu"], false);
    }

    #[test]
    fn search_recipes_filtered_with_a_blank_filter_lists_everything_by_path() {
        let ws = temp_workspace();

        let found = search_filtered(&ws, "  ", "");

        assert_eq!(
            paths_of(&found),
            ["Salmon Bowl.cook", "Pancakes.cook", "Week.menu"]
        );
        assert_eq!(found[2]["metadata"], serde_json::json!({}));
    }

    #[test]
    fn search_recipes_filtered_combines_a_text_query_with_the_filter() {
        let ws = temp_workspace();

        let found = search_filtered(&ws, "flour", r#"{"where": {"tags": {"has": "breakfast"}}}"#);
        let none = search_filtered(&ws, "flour", r#"{"where": {"tags": {"has": "fish"}}}"#);

        assert_eq!(paths_of(&found), ["Pancakes.cook"]);
        assert_eq!(paths_of(&none), Vec::<String>::new());
    }

    #[test]
    fn search_recipes_filtered_rejects_a_malformed_filter() {
        let ws = temp_workspace();

        let err = tokio::runtime::Runtime::new()
            .unwrap()
            .block_on(search_recipes_filtered(
                ws.base_dir(),
                String::new(),
                r#"{"where": {"tags": {"startsWith": "x"}}}"#.to_string(),
            ))
            .unwrap_err();

        assert!(err.reason.contains("invalid filter"), "{}", err.reason);
    }

    #[test]
    fn search_recipes_ranks_query_matches_and_reports_metadata() {
        let ws = temp_workspace();
        let entries = search(&ws, "salmon");
        assert!(!entries.is_empty());
        let first = &entries[0];
        assert!(first["path"]
            .as_str()
            .unwrap()
            .ends_with("Dinner/Salmon Bowl.cook"));
        assert_eq!(first["name"], "Salmon Bowl");
        assert_eq!(first["title"], "Salmon Rice Bowl");
        assert_eq!(first["tags"], serde_json::json!(["fish", "quick"]));
        assert_eq!(first["isMenu"], false);
        assert_eq!(first["servings"], 2);
        assert!(entries
            .iter()
            .all(|e| !e["path"].as_str().unwrap().ends_with("Pancakes.cook")));
    }

    #[test]
    fn search_recipes_blank_query_lists_everything() {
        let ws = temp_workspace();
        let entries = search(&ws, "   ");
        let paths: Vec<&str> = entries
            .iter()
            .map(|e| e["path"].as_str().unwrap())
            .collect();
        assert_eq!(paths.len(), 3, "{paths:?}");
        assert!(paths.iter().any(|p| p.ends_with("Pancakes.cook")));
        assert!(paths.iter().any(|p| p.ends_with("Week.menu")));
        let menu = entries
            .iter()
            .find(|e| e["path"].as_str().unwrap().ends_with("Week.menu"))
            .unwrap();
        assert_eq!(menu["isMenu"], true);
        assert_eq!(menu["title"], serde_json::Value::Null);
        assert_eq!(menu["name"], "Week");
    }

    #[test]
    fn search_recipes_blank_query_keeps_same_titled_recipes() {
        let ws = temp_workspace();
        ws.write(
            "Dinner/Bowl A.cook",
            "---\ntitle: Bowl\n---\nAdd @rice{1%cup}.\n",
        );
        ws.write(
            "Dinner/Bowl B.cook",
            "---\ntitle: Bowl\n---\nAdd @quinoa{1%cup}.\n",
        );
        let entries = search(&ws, "");
        let paths: Vec<&str> = entries
            .iter()
            .map(|e| e["path"].as_str().unwrap())
            .collect();
        assert_eq!(paths.len(), 5, "{paths:?}");
        assert!(paths.iter().any(|p| p.ends_with("Dinner/Bowl A.cook")));
        assert!(paths.iter().any(|p| p.ends_with("Dinner/Bowl B.cook")));
        let mut sorted = paths.clone();
        sorted.sort();
        assert_eq!(paths, sorted, "listing must be path-sorted");
    }

    #[test]
    fn search_recipes_rejects_missing_directory() {
        let ws = temp_workspace();
        let missing = format!("{}/nope", ws.base_dir());
        let err = tokio::runtime::Runtime::new()
            .unwrap()
            .block_on(search_recipes(missing, String::new()))
            .unwrap_err();
        assert!(err.reason.starts_with("searchRecipes:"), "{}", err.reason);
    }

    const PANTRY: &str = r#"
[fridge]
milk = { expire = "10.05.2026", quantity = "1%L" }
eggs = "6"

[pantry]
flour = { quantity = "300%g", low = "500%g" }
salt = {}
"#;

    #[test]
    fn parse_pantry_reports_sections_items_and_low_stock() {
        let json = parse_pantry(PANTRY.to_string()).unwrap();
        let v: serde_json::Value = serde_json::from_str(&json).unwrap();
        let sections = v["sections"].as_array().unwrap();
        assert_eq!(sections.len(), 2);
        assert_eq!(sections[0]["name"], "fridge");
        let milk = &sections[0]["items"][0];
        assert_eq!(milk["name"], "milk");
        assert_eq!(milk["quantity"], "1%L");
        assert_eq!(milk["expire"], "10.05.2026");
        assert_eq!(milk["bought"], serde_json::Value::Null);
        assert_eq!(milk["isLow"], false);
        let flour = &sections[1]["items"][0];
        assert_eq!(flour["low"], "500%g");
        assert_eq!(flour["isLow"], true);
        assert_eq!(
            v["lowStock"],
            serde_json::json!([{ "name": "flour", "section": "pantry", "quantity": "300%g", "low": "500%g" }])
        );
    }

    #[test]
    fn parse_pantry_rejects_invalid_toml() {
        let err = parse_pantry("[fridge\nmilk = ".to_string()).unwrap_err();
        assert!(err.reason.starts_with("parsePantry:"), "{}", err.reason);
    }

    #[test]
    fn parse_pantry_adds_stock_and_date_fields() {
        let json = parse_pantry(
            "[fridge]\nmilk = { quantity = \"0%L\", expire = \"10.05.2026\", bought = \"garbage\" }\n\
             eggs = \"6\"\nsalt = \"\"\n"
                .to_string(),
        )
        .unwrap();
        let v: serde_json::Value = serde_json::from_str(&json).unwrap();
        let items = &v["sections"][0]["items"];
        assert_eq!(items[0]["isOutOfStock"], true);
        assert_eq!(items[0]["expireDate"], "2026-05-10");
        assert_eq!(items[0]["boughtDate"], serde_json::Value::Null);
        assert_eq!(items[0]["bought"], "garbage");
        assert_eq!(items[1]["isOutOfStock"], false);
        assert_eq!(items[2]["isOutOfStock"], false, "no quantity means we have it");
    }

    #[test]
    fn parse_pantry_accepts_a_comment_only_file() {
        let json = parse_pantry("# just a comment\n".to_string()).unwrap();
        let v: serde_json::Value = serde_json::from_str(&json).unwrap();
        assert_eq!(v["sections"], serde_json::json!([]));
    }

    #[test]
    fn edit_pantry_applies_the_edit() {
        let out = edit_pantry(
            "[fridge]\nmilk = \"1%L\"\n".to_string(),
            r#"{"op":"remove","section":"fridge","name":"milk"}"#.to_string(),
        )
        .unwrap();
        assert!(!out.contains("milk"), "{out}");
    }

    #[test]
    fn edit_pantry_errors_name_their_caller() {
        let err = edit_pantry("".to_string(), "{\"op\":\"nope\"}".to_string()).unwrap_err();
        assert!(err.reason.starts_with("editPantry:"), "{}", err.reason);
        let err = edit_pantry(
            "[fridge]\n".to_string(),
            r#"{"op":"remove","section":"fridge","name":"milk"}"#.to_string(),
        )
        .unwrap_err();
        assert_eq!(err.reason, "editPantry: item 'milk' not found in section 'fridge'");
    }

    #[test]
    fn edit_pantry_rejects_unknown_fields() {
        let err = edit_pantry(
            "[fridge]\nmilk = \"1%L\"\n".to_string(),
            r#"{"op":"update","section":"fridge","name":"milk","fields":{"expiry":"x"}}"#.to_string(),
        )
        .unwrap_err();
        assert!(err.reason.starts_with("editPantry: invalid edit:"), "{}", err.reason);
    }

    #[test]
    fn check_pantry_error_names_its_caller() {
        let err =
            check_pantry("[fridge\nmilk = ".to_string(), vec!["milk".to_string()]).unwrap_err();
        assert!(err.reason.starts_with("checkPantry:"), "{}", err.reason);
    }

    #[test]
    fn check_pantry_is_case_insensitive_and_reports_misses() {
        let json = check_pantry(
            PANTRY.to_string(),
            vec![
                "Eggs".to_string(),
                "butter".to_string(),
                "flour".to_string(),
            ],
        )
        .unwrap();
        let v: Vec<serde_json::Value> = serde_json::from_str(&json).unwrap();
        assert_eq!(
            v[0],
            serde_json::json!({ "name": "Eggs", "inStock": true, "section": "fridge", "quantity": "6", "isLow": false })
        );
        assert_eq!(
            v[1],
            serde_json::json!({ "name": "butter", "inStock": false, "section": null, "quantity": null, "isLow": false })
        );
        assert_eq!(v[2]["inStock"], true);
        assert_eq!(v[2]["isLow"], true);
    }
}

#[cfg(test)]
mod sync_status_tests {
    use super::*;

    #[test]
    fn detects_direct_payment_required_debug_text() {
        // What most call sites produce: SyncError::PaymentRequired propagated
        // unchanged, `format!("{:?}", e)`'d by run_async/start_sync.
        assert!(is_payment_required_error("PaymentRequired"));
    }

    #[test]
    fn detects_payment_required_wrapped_by_download_loop() {
        // `syncer::download_loop` re-wraps any non-Unauthorized error into
        // SyncError::Unknown(format!("Check download failed: {e}")), which
        // loses the variant but keeps PaymentRequired's Display text.
        let wrapped = "Unknown(\"Check download failed: Sync requires a paid plan\")";
        assert!(is_payment_required_error(wrapped));
    }

    #[test]
    fn does_not_flag_unrelated_errors() {
        assert!(!is_payment_required_error("Unauthorized"));
        assert!(!is_payment_required_error(
            "IoErrorGeneric(Os { code: 2, kind: NotFound, message: \"No such file or directory\" })"
        ));
        assert!(!is_payment_required_error("Sync failed"));
    }

    #[test]
    fn does_not_flag_an_io_error_whose_path_merely_contains_the_variant_name() {
        // A recipe folder or file literally named "PaymentRequired" must not
        // paywall an unrelated IO error — only an exact (trimmed) match on
        // the direct forms counts, never a substring match.
        let message = "IoError { path: \"/Users/alex/PaymentRequired/notes.cook\", \
            source: Os { code: 2, kind: NotFound, message: \"No such file or directory\" } }";
        assert!(!is_payment_required_error(message));
    }

    #[test]
    fn detects_exact_display_text() {
        assert!(is_payment_required_error("Sync requires a paid plan"));
    }

    #[test]
    fn does_not_flag_display_text_as_a_mere_substring() {
        // Same tightening as the Debug case: the Display text must match
        // exactly, not just appear somewhere in a longer message.
        assert!(!is_payment_required_error(
            "context: Sync requires a paid plan (retry later)"
        ));
    }

    #[test]
    fn trims_surrounding_whitespace_before_exact_matching() {
        assert!(is_payment_required_error("  PaymentRequired  "));
        assert!(is_payment_required_error("\nSync requires a paid plan\n"));
    }

    // These exercise `SyncStatusState::apply_status_changed`/`apply_complete`
    // directly rather than the `NapiSyncStatusListener` trait methods: the
    // trait methods also call `notify_js_callback`, whose `ThreadsafeFunction`
    // needs real napi runtime symbols that a plain `cargo test` binary (no
    // Node host) can't link. The `apply_*` methods hold 100% of the mapping
    // logic the trait methods delegate to, so this covers the same behavior.

    #[test]
    fn on_complete_maps_payment_required_debug_text_without_generic_error() {
        let mut state = SyncStatusState::default();
        state.apply_complete(false, Some("PaymentRequired".to_string()));
        assert_eq!(state.status, "payment_required");
        assert!(
            state.last_error.is_none(),
            "payment_required must not carry the generic error text"
        );
    }

    #[test]
    fn on_complete_maps_wrapped_payment_required_from_download_loop() {
        let mut state = SyncStatusState::default();
        state.apply_complete(
            false,
            Some("Unknown(\"Check download failed: Sync requires a paid plan\")".to_string()),
        );
        assert_eq!(state.status, "payment_required");
        assert!(state.last_error.is_none());
    }

    #[test]
    fn on_complete_keeps_generic_error_for_other_failures() {
        let mut state = SyncStatusState::default();
        state.apply_complete(false, Some("Unauthorized".to_string()));
        assert_eq!(state.status, "error");
        assert_eq!(state.last_error.as_deref(), Some("Unauthorized"));
    }

    #[test]
    fn on_complete_success_still_marks_idle_and_clears_error() {
        let mut state = SyncStatusState::default();
        state.apply_complete(true, None);
        assert_eq!(state.status, "idle");
        assert!(state.last_error.is_none());
        assert!(state.last_synced.is_some());
    }

    #[test]
    fn on_status_changed_error_variant_also_detects_payment_required() {
        let mut state = SyncStatusState::default();
        state.apply_status_changed(cooklang_sync_client::SyncStatus::Error {
            message: "PaymentRequired".to_string(),
        });
        assert_eq!(state.status, "payment_required");
        assert!(state.last_error.is_none());
    }

    #[test]
    fn on_status_changed_error_variant_keeps_generic_error_message() {
        let mut state = SyncStatusState::default();
        state.apply_status_changed(cooklang_sync_client::SyncStatus::Error {
            message: "boom".to_string(),
        });
        assert_eq!(state.status, "error");
        assert_eq!(state.last_error.as_deref(), Some("boom"));
    }

    #[test]
    fn on_status_changed_non_error_variants_are_unaffected() {
        let mut state = SyncStatusState::default();
        state.apply_status_changed(cooklang_sync_client::SyncStatus::Downloading);
        assert_eq!(state.status, "downloading");
    }
}

#[cfg(test)]
mod recipe_images_tests {
    use super::*;
    use std::fs;

    /// Creates a temp dir with `Recipe.cook` plus the given sibling image files.
    fn fixture(name: &str, images: &[&str]) -> (std::path::PathBuf, String) {
        let dir = std::env::temp_dir().join(format!(
            "cooklang-images-{}-{}",
            name,
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();
        let recipe = dir.join("Pancakes.cook");
        fs::write(&recipe, "Crack the @eggs{2}.\nFry it.\n").unwrap();
        for image in images {
            fs::write(dir.join(image), b"fake").unwrap();
        }
        (dir.clone(), recipe.to_string_lossy().to_string())
    }

    #[test]
    fn reports_no_images_when_folder_has_none() {
        let (_dir, path) = fixture("none", &[]);
        let json = napi_recipe_images(path).unwrap();
        let value: serde_json::Value = serde_json::from_str(&json).unwrap();
        assert!(value["title"].is_null());
        assert_eq!(value["steps"].as_object().unwrap().len(), 0);
    }

    #[test]
    fn finds_the_sibling_title_image() {
        let (_dir, path) = fixture("title", &["Pancakes.jpg"]);
        let json = napi_recipe_images(path).unwrap();
        let value: serde_json::Value = serde_json::from_str(&json).unwrap();
        assert!(value["title"].as_str().unwrap().ends_with("Pancakes.jpg"));
    }

    #[test]
    fn finds_a_title_image_for_every_supported_extension() {
        for ext in ["jpg", "jpeg", "png", "webp"] {
            let (_dir, path) = fixture(ext, &[&format!("Pancakes.{ext}")]);
            let json = napi_recipe_images(path).unwrap();
            let value: serde_json::Value = serde_json::from_str(&json).unwrap();
            assert!(
                value["title"]
                    .as_str()
                    .unwrap_or_default()
                    .ends_with(&format!("Pancakes.{ext}")),
                "extension {ext} was not discovered"
            );
        }
    }

    // `Recipe.N.ext` is the linear form: step N across all sections, stored at [0][N-1].
    #[test]
    fn stores_linear_step_images_under_section_zero() {
        let (_dir, path) = fixture("linear", &["Pancakes.1.jpg", "Pancakes.3.png"]);
        let json = napi_recipe_images(path).unwrap();
        let value: serde_json::Value = serde_json::from_str(&json).unwrap();
        assert!(value["steps"]["0"]["0"].as_str().unwrap().ends_with("Pancakes.1.jpg"));
        assert!(value["steps"]["0"]["2"].as_str().unwrap().ends_with("Pancakes.3.png"));
    }

    // `Recipe.S.N.ext` is the sectioned form: section S step N, stored at [S-1][N-1].
    #[test]
    fn stores_section_step_images_under_the_section_index() {
        let (_dir, path) = fixture("sectioned", &["Pancakes.2.4.jpg"]);
        let json = napi_recipe_images(path).unwrap();
        let value: serde_json::Value = serde_json::from_str(&json).unwrap();
        assert!(value["steps"]["1"]["3"].as_str().unwrap().ends_with("Pancakes.2.4.jpg"));
    }

    #[test]
    fn a_section_image_wins_over_a_linear_one_for_the_same_step() {
        let (_dir, path) =
            fixture("overlap", &["Pancakes.1.jpg", "Pancakes.2.jpg", "Pancakes.1.1.jpg"]);
        let json = napi_recipe_images(path).unwrap();
        let value: serde_json::Value = serde_json::from_str(&json).unwrap();
        assert!(value["steps"]["0"]["0"].as_str().unwrap().ends_with("Pancakes.1.1.jpg"));
        assert!(value["steps"]["0"]["1"].as_str().unwrap().ends_with("Pancakes.2.jpg"));
    }

    // `cooklang-find` checks metadata before sibling files, so a recipe's own
    // `image:` wins over `Recipe.jpg`, while sibling step images are still found.
    // The preview and `cooklang.api.recipeImages` both rely on this order.
    #[test]
    fn metadata_image_wins_over_the_sibling_title_image() {
        let (dir, path) = fixture("precedence", &["Pancakes.jpg", "Pancakes.1.jpg"]);
        fs::write(
            dir.join("Pancakes.cook"),
            "---\nimage: hero.jpg\n---\nCrack the @eggs{2}.\nFry it.\n",
        )
        .unwrap();
        let json = napi_recipe_images(path).unwrap();
        let value: serde_json::Value = serde_json::from_str(&json).unwrap();
        assert_eq!(value["title"], "hero.jpg");
        assert!(value["steps"]["0"]["0"].as_str().unwrap().ends_with("Pancakes.1.jpg"));
    }

    #[test]
    fn errors_when_the_recipe_does_not_exist() {
        assert!(napi_recipe_images("/definitely/not/here/Nope.cook".to_string()).is_err());
    }

    #[test]
    fn content_reports_the_metadata_image_verbatim() {
        let json = napi_recipe_images_from_content(
            "---\ntitle: Pancakes\nimage: https://cdn.example/p.jpg\n---\nMix @eggs{2}.\n".to_string(),
        )
        .unwrap();
        let value: serde_json::Value = serde_json::from_str(&json).unwrap();
        assert_eq!(value["title"], "https://cdn.example/p.jpg");
        assert_eq!(value["steps"].as_object().unwrap().len(), 0);
    }

    #[test]
    fn content_takes_the_first_entry_of_an_images_list() {
        let json = napi_recipe_images_from_content(
            "---\nimages:\n  - https://cdn.example/a.jpg\n  - https://cdn.example/b.jpg\n---\nMix.\n".to_string(),
        )
        .unwrap();
        let value: serde_json::Value = serde_json::from_str(&json).unwrap();
        assert_eq!(value["title"], "https://cdn.example/a.jpg");
    }

    #[test]
    fn content_without_an_image_has_no_title_image() {
        let json = napi_recipe_images_from_content("Mix @eggs{2}.\n".to_string()).unwrap();
        let value: serde_json::Value = serde_json::from_str(&json).unwrap();
        assert!(value["title"].is_null());
        assert_eq!(value["steps"].as_object().unwrap().len(), 0);
    }
}

#[cfg(test)]
mod tojson_tests {
    use super::*;

    #[test]
    fn report_templates_can_return_json() {
        let out = render_report(
            "Mix @flour{200%g}.".to_string(),
            r#"{{ {"a": [1, 2], "s": "x<y"} | tojson }}"#.to_string(),
            "{}".to_string(),
        );
        let v: serde_json::Value = serde_json::from_str(&out).unwrap();
        let json: serde_json::Value = serde_json::from_str(v["output"].as_str().unwrap()).unwrap();
        assert_eq!(json, serde_json::json!({ "a": [1, 2], "s": "x<y" }));
    }
}
