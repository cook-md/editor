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

//! Pure helpers around cooklang::shopping_list. No NAPI, no filesystem.

use cooklang::shopping_list::{self, CheckEntry, IngredientItem, ShoppingList, ShoppingListItem};
use cooklang::Quantity;
use serde_json::Value;
use std::collections::HashSet;

/// Parse `.shopping-list` text → `ShoppingList`.
pub fn parse_list(text: &str) -> Result<ShoppingList, String> {
    shopping_list::parse(text).map_err(|e| e.to_string())
}

/// Serialize `ShoppingList` → `.shopping-list` text.
pub fn write_list(list: &ShoppingList) -> Result<String, String> {
    let mut buf = Vec::new();
    shopping_list::write(list, &mut buf).map_err(|e| e.to_string())?;
    String::from_utf8(buf).map_err(|e| e.to_string())
}

/// The list as the JSON the TypeScript side reads: serde's shape, but with each
/// quantity as its text in the file (`2%l`), which is what the plugin API has
/// always handed out. cooklang itself serializes a structured quantity.
pub fn list_to_json(list: &ShoppingList) -> Result<String, String> {
    let mut json = serde_json::to_value(list).map_err(|e| e.to_string())?;
    map_quantities(&mut json["items"], &|quantity| {
        let quantity: Quantity = serde_json::from_value(quantity).map_err(|e| e.to_string())?;
        Ok(quantity.to_cooklang().into())
    })?;
    Ok(json.to_string())
}

/// The reverse of [`list_to_json`].
pub fn list_from_json(json: &str) -> Result<ShoppingList, String> {
    let mut json: Value = serde_json::from_str(json).map_err(|e| e.to_string())?;
    map_quantities(&mut json["items"], &|quantity| {
        let text = quantity.as_str().ok_or("quantity must be a string or null")?;
        serde_json::to_value(parse_quantity(text)).map_err(|e| e.to_string())
    })?;
    serde_json::from_value(json).map_err(|e| e.to_string())
}

/// Replace every non-null ingredient quantity in a JSON item list, at any depth.
fn map_quantities(
    items: &mut Value,
    convert: &dyn Fn(Value) -> Result<Value, String>,
) -> Result<(), String> {
    for item in items.as_array_mut().into_iter().flatten() {
        if let Some(quantity) = item.pointer_mut("/Ingredient/quantity") {
            if !quantity.is_null() {
                *quantity = convert(quantity.take())?;
            }
        }
        if let Some(children) = item.pointer_mut("/Recipe/children") {
            map_quantities(children, convert)?;
        }
    }
    Ok(())
}

/// Read quantity text by the rules of the file itself. Text those rules cannot
/// hold on one line is kept as plain text.
fn parse_quantity(text: &str) -> Quantity {
    let line = shopping_list::parse(&format!("x{{{text}}}")).ok();
    match line.as_ref().map(|list| list.items.as_slice()) {
        Some([ShoppingListItem::Ingredient(IngredientItem { name, quantity: Some(quantity), .. })])
            if name == "x" =>
        {
            quantity.clone()
        }
        _ => Quantity::new(text.to_string().into(), None),
    }
}

/// Parse `.shopping-checked` text → list of log entries.
pub fn parse_checked_log(text: &str) -> Vec<CheckEntry> {
    shopping_list::parse_checked(text)
}

/// Serialize a single check entry to the line form used in `.shopping-checked`.
pub fn write_checked_entry(entry: &CheckEntry) -> Result<String, String> {
    let mut buf = Vec::new();
    shopping_list::write_check_entry(entry, &mut buf).map_err(|e| e.to_string())?;
    String::from_utf8(buf).map_err(|e| e.to_string())
}

/// Derive the set of currently-checked ingredient names (lowercased) from a log.
pub fn checked_set_from_log(entries: &[CheckEntry]) -> HashSet<String> {
    shopping_list::checked_set(entries)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trips_single_ingredient() {
        let text = "pasta\n";
        let list = parse_list(text).expect("parse");
        assert_eq!(list.items.len(), 1);
        assert!(matches!(&list.items[0], ShoppingListItem::Ingredient(i) if i.name == "pasta"));
        let out = write_list(&list).expect("write");
        assert_eq!(out.trim(), "pasta");
    }

    #[test]
    fn round_trips_recipe_with_multiplier() {
        let text = "./pasta{2}\n";
        let list = parse_list(text).expect("parse");
        assert_eq!(list.items.len(), 1);
        match &list.items[0] {
            ShoppingListItem::Recipe(r) => {
                assert_eq!(r.path, "pasta");
                assert_eq!(r.multiplier, Some(2.0));
            }
            _ => panic!("expected recipe"),
        }
        let out = write_list(&list).expect("write");
        assert!(out.contains("pasta"));
        assert!(out.contains("2"));
        // Round-trip parse-equals check
        let reparsed = parse_list(&out).expect("reparse");
        assert_eq!(reparsed, list);
    }

    #[test]
    fn round_trips_nested_children() {
        let text = "./menu/weekday{1}\n  ./pasta{1}\n  salad\n";
        let list = parse_list(text).expect("parse");
        assert_eq!(list.items.len(), 1);
        match &list.items[0] {
            ShoppingListItem::Recipe(r) => {
                assert_eq!(r.path, "menu/weekday");
                assert_eq!(r.children.len(), 2);
            }
            _ => panic!("expected recipe"),
        }
        let out = write_list(&list).expect("write");
        let reparsed = parse_list(&out).expect("reparse");
        assert_eq!(reparsed, list);
    }

    /// The NAPI bridge moves the list through serde JSON; free-hand lines
    /// (top-level, nested, and `? ` selection lines) must come back verbatim.
    /// The writer emits selection lines first in a block, so the fixture does too.
    #[test]
    fn round_trips_free_hand_lines_through_json() {
        let through_json = |text: &str| -> String {
            let list = parse_list(text).expect("parse");
            let json = list_to_json(&list).expect("to json");
            let back = list_from_json(&json).expect("from json");
            write_list(&back).expect("write")
        };
        // The example from cook-md/editor#276.
        let issue = "./Dinner/Pasta{2}\nmilk{2%l}\nlemons{3}\nbread\n./Plans/Week.menu\n  ./Dinner/Soup\n  olive oil{200%ml}\n";
        assert_eq!(through_json(issue), issue);

        let text = "./Dinner/Pasta{2}\nmilk{2%l}\nlemons{3}\nbread\n./Plans/Week.menu\n  ? salt{a pinch}\n  ? ./Sides/Bread{0.5}\n  ./Dinner/Soup\n  olive oil{200%ml}\n";
        assert_eq!(through_json(text), text);
    }

    /// TypeScript and plugins read a quantity as the text between the braces.
    #[test]
    fn json_quantities_are_text() {
        let list = parse_list("milk{2%l}\nbread\n./Soup\n  ? salt{a pinch}\n  garlic{1-2%cloves}\n")
            .expect("parse");
        let json: serde_json::Value =
            serde_json::from_str(&list_to_json(&list).expect("to json")).expect("valid json");
        let items = &json["items"];
        assert_eq!(items[0]["Ingredient"]["quantity"], "2%l");
        assert!(items[1]["Ingredient"]["quantity"].is_null());
        let children = &items[2]["Recipe"]["children"];
        assert_eq!(children[0]["Ingredient"]["quantity"], "a pinch");
        assert_eq!(children[1]["Ingredient"]["quantity"], "1-2%cloves");
    }

    #[test]
    fn json_without_a_quantity_key_is_accepted() {
        let list = list_from_json(r#"{"items":[{"Ingredient":{"name":"bread"}}]}"#).expect("from json");
        assert_eq!(write_list(&list).expect("write"), "bread\n");
    }

    #[test]
    fn empty_input_yields_empty_list() {
        let list = parse_list("").expect("parse");
        assert!(list.items.is_empty());
        let out = write_list(&list).expect("write");
        assert_eq!(out, "");
    }
}

#[cfg(test)]
mod checked_tests {
    use super::*;

    #[test]
    fn last_write_wins_for_same_ingredient() {
        let log_text = "+ flour\n- flour\n+ flour\n";
        let entries = parse_checked_log(log_text);
        let set = checked_set_from_log(&entries);
        assert!(set.contains("flour"));

        let log_text = "+ flour\n- flour\n";
        let entries = parse_checked_log(log_text);
        let set = checked_set_from_log(&entries);
        assert!(!set.contains("flour"));
    }

    #[test]
    fn entry_write_produces_parseable_line() {
        let entry = CheckEntry::Checked("flour".into());
        let line = write_checked_entry(&entry).unwrap();
        let parsed = parse_checked_log(&line);
        assert_eq!(parsed.len(), 1);
        let set = checked_set_from_log(&parsed);
        assert!(set.contains("flour"));
    }

    #[test]
    fn checked_set_is_case_insensitive_lowercase() {
        let entries = parse_checked_log("+ Flour\n");
        let set = checked_set_from_log(&entries);
        assert!(set.contains("flour"));
    }

    #[test]
    fn empty_log_yields_empty_set() {
        let entries = parse_checked_log("");
        assert!(entries.is_empty());
        assert!(checked_set_from_log(&entries).is_empty());
    }
}

/// Return a compacted log: entries whose name is in `current_ingredients`
/// (case-insensitive) are kept, others are dropped.
///
/// Delegates to cooklang-rs's `compact_checked`.
pub fn compact_checked_log<'a, I>(
    entries: &[CheckEntry],
    current_ingredients: I,
) -> Vec<CheckEntry>
where
    I: IntoIterator<Item = &'a str>,
{
    shopping_list::compact_checked(entries, current_ingredients)
}

#[cfg(test)]
mod compact_tests {
    use super::*;

    #[test]
    fn drops_entries_for_missing_ingredients() {
        let entries = parse_checked_log("+ flour\n+ sugar\n+ milk\n");
        let compacted = compact_checked_log(&entries, ["flour", "sugar"]);
        let set = checked_set_from_log(&compacted);
        assert!(set.contains("flour"));
        assert!(set.contains("sugar"));
        assert!(!set.contains("milk"));
    }

    #[test]
    fn keeps_all_when_all_ingredients_present() {
        let entries = parse_checked_log("+ flour\n+ sugar\n");
        let compacted = compact_checked_log(&entries, ["flour", "sugar"]);
        assert_eq!(compacted.len(), 2);
    }

    #[test]
    fn empty_ingredients_drops_everything() {
        let entries = parse_checked_log("+ flour\n");
        let compacted = compact_checked_log(&entries, Vec::<&str>::new());
        assert!(compacted.is_empty());
    }
}

/// Names the editor's plugin API accepts must survive a write and a parse.
/// The API rejects the shapes that do not: `--` and `[-` (comments), a name
/// ending in a `{...}` group, a quantity containing `{`, a leading `./` or
/// `? `, and surrounding whitespace. Other braces read back fine, and the
/// parser itself produces them (`milk{2%l` with no closing brace).
#[cfg(test)]
mod free_hand_name_tests {
    use super::*;

    #[test]
    fn accepted_free_hand_names_round_trip() {
        let cases = [
            ("/x", None), ("../x", None), ("?x", None), (".x", None), ("@milk", None),
            ("salt # sea", None), ("half-and-half", None), ("- milk", None), ("[x] milk", None),
            ("x -]", None), ("milk %", Some("2%l")), ("milk{2%l", None), ("a{", None), ("{a", None),
            ("a}{b", None), ("a{b}c", None), ("a{b", Some("2")), ("milk", Some("2}%l")), ("olive oil", Some("1/2%cup")), ("salt", Some("a pinch")),
        ];
        for (name, quantity) in cases {
            let list = ShoppingList {
                items: vec![ShoppingListItem::Ingredient(IngredientItem {
                    name: name.into(),
                    quantity: quantity.map(parse_quantity),
                    optional: false,
                })],
            };
            let text = write_list(&list).expect("write");
            assert_eq!(parse_list(&text).expect("parse"), list, "{name:?} wrote {text:?}");
        }
    }
}
