import { isKnownUnit } from "./fields";
import { unplacedGroupIds } from "./retailers";
import { MAX_QUANTITY, MAX_RATE } from "./review";
import type { Field, Issue, ProductRow, ReviewState, RowFieldKey } from "./types";

const OPTIONAL_ROW_FIELDS: { key: RowFieldKey; label: string }[] = [
  { key: "rate", label: "Selling rate" },
  { key: "discountOrScheme", label: "Discount / scheme" },
];

function normaliseName(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9ऀ-ॿ]+/g, " ").trim();
}

function rowLabel(row: ProductRow, index: number): string {
  return row.productName.value ? `"${row.productName.value}"` : `row ${index + 1}`;
}

/**
 * Deterministic review rules (DESIGN.md §B.0.3 step 3, §F.6).
 * Blocking issues prevent confirmation; warnings must be visible but may be accepted.
 * Rule of thumb: anything "unclear" blocks — a human must decide what it says.
 */
export function validateReview(state: ReviewState): Issue[] {
  const issues: Issue[] = [];

  if (state.groups.length === 0 && state.rows.length === 0) {
    issues.push({
      code: "NO_CONTENT",
      severity: "blocking",
      message: "No retailers or products were found. Add them manually or re-upload a clearer document.",
    });
    return issues;
  }

  const unassigned = state.rows.filter((r) => r.groupId === null);
  if (unassigned.length > 0) {
    issues.push({
      code: "UNASSIGNED_ROWS",
      severity: "blocking",
      message: `${unassigned.length} product row(s) are not linked to any retailer. Assign each row to the correct Kirana store.`,
    });
  }

  // A name that only looks like a retailer on record is never assigned to it: a person says which store it is (D-083).
  const unplaced = unplacedGroupIds(state);
  const placements = state.understanding?.placements ?? [];
  for (const p of placements) {
    if (!unplaced.has(p.groupId) || p.reason !== "similar") continue;
    const name = state.groups.find((g) => g.id === p.groupId)?.retailerName.value ?? "";
    issues.push({
      code: "RETAILER_NOT_CONFIRMED",
      severity: "blocking",
      groupId: p.groupId,
      field: "retailerName",
      message: `"${name}" looks like ${p.candidates.map((c) => `"${c}"`).join(" or ")}. Choose the store before approving.`,
    });
  }
  const twin = state.understanding?.duplicateOf;
  if (twin) {
    issues.push({ code: "POSSIBLE_DUPLICATE_DOCUMENT", severity: "warning", message: `This document has the same retailers and lines as "${twin.documentName}". Check it is not the same paper before approving.` });
  }
  for (const [rowId, c] of Object.entries(state.understanding?.comparisons ?? {})) {
    const row = state.rows.find((r) => r.id === rowId);
    if (row && c.kind === "similar") {
      issues.push({ rowId, groupId: row.groupId ?? undefined, code: "SIMILAR_PRODUCT", severity: "warning", field: "productName", message: `"${row.productName.value}" looks like "${c.name}" on this retailer's records. It was kept as written; check it is the product you mean.` });
    }
  }

  const seenNames = new Map<string, string>();
  for (const group of state.groups) {
    const name = group.retailerName;
    if (name.status === "missing" || name.status === "not_applicable") {
      issues.push({
        code: "RETAILER_NAME_MISSING",
        severity: "blocking",
        groupId: group.id,
        field: "retailerName",
        message: "Retailer name is missing.",
      });
    } else if (name.status === "unclear") {
      issues.push({
        code: "RETAILER_NAME_UNCLEAR",
        severity: "blocking",
        groupId: group.id,
        field: "retailerName",
        message: `Retailer name is unclear${name.raw ? ` (read as "${name.raw}")` : ""}. Please confirm it.`,
      });
    } else if (name.value) {
      const key = normaliseName(name.value);
      const earlier = seenNames.get(key);
      if (earlier) {
        issues.push({
          code: "POSSIBLE_DUPLICATE_RETAILER",
          severity: "warning",
          groupId: group.id,
          field: "retailerName",
          message: `"${name.value}" appears more than once. Merge the rows if this is the same store, or keep separate orders if not.`,
        });
      } else {
        seenNames.set(key, group.id);
      }
    }

    if (group.deliveryOrInstructions.status === "unclear") {
      issues.push({
        code: "VALUE_UNCLEAR",
        severity: "blocking",
        groupId: group.id,
        field: "deliveryOrInstructions",
        message: "Delivery date / instructions are unclear. Correct them or mark them as missing.",
      });
    }

    if (!state.rows.some((r) => r.groupId === group.id)) {
      issues.push({
        code: "RETAILER_WITHOUT_PRODUCTS",
        severity: "blocking",
        groupId: group.id,
        message: "This retailer has no product rows. Add products or remove the retailer.",
      });
    }
  }

  state.rows.forEach((row, index) => {
    const label = rowLabel(row, index);
    const at = { rowId: row.id, groupId: row.groupId ?? undefined };

    pushRequired(issues, row.productName, at, "productName", {
      missing: ["PRODUCT_NAME_MISSING", `Product name is missing in row ${index + 1}.`],
      unclear: ["PRODUCT_NAME_UNCLEAR", `Product name in row ${index + 1} is unclear${row.productName.raw ? ` (read as "${row.productName.raw}")` : ""}.`],
    });
    pushRequired(issues, row.quantity, at, "quantity", {
      missing: ["QUANTITY_MISSING", `Quantity is missing for ${label}.`],
      unclear: ["QUANTITY_UNCLEAR", `Quantity for ${label} is unclear${row.quantity.raw ? ` (read as "${row.quantity.raw}")` : ""}.`],
    });
    pushRequired(issues, row.unit, at, "unit", {
      missing: ["UNIT_MISSING", `Unit is missing for ${label}.`],
      unclear: ["UNIT_UNCLEAR", `Unit for ${label} is uncertain${row.unit.raw ? ` (read as "${row.unit.raw}")` : ""}.`],
    });

    if (row.quantity.status === "present" && row.quantity.value !== null) {
      if (row.quantity.value <= 0) {
        issues.push({ ...at, code: "QUANTITY_NOT_POSITIVE", severity: "blocking", field: "quantity", message: `Quantity for ${label} must be greater than zero.` });
      } else if (row.quantity.value > MAX_QUANTITY) {
        issues.push({ ...at, code: "QUANTITY_TOO_LARGE", severity: "blocking", field: "quantity", message: `Quantity ${row.quantity.value} for ${label} is above the allowed maximum of ${MAX_QUANTITY}. Check the reading.` });
      } else if (!Number.isInteger(row.quantity.value)) {
        issues.push({ ...at, code: "QUANTITY_NOT_WHOLE", severity: "warning", field: "quantity", message: `Quantity for ${label} is not a whole number. Check the unit.` });
      }
    }
    if (row.unit.status === "present" && row.unit.value && !isKnownUnit(row.unit.value)) {
      issues.push({ ...at, code: "UNIT_UNRECOGNISED", severity: "warning", field: "unit", message: `Unit "${row.unit.value}" for ${label} is not in the known unit list.` });
    }
    if (row.rate.status === "present" && row.rate.value !== null && row.rate.value > MAX_RATE) {
      issues.push({ ...at, code: "RATE_TOO_LARGE", severity: "blocking", field: "rate", message: `Selling rate for ${label} is above the allowed maximum. Check the reading.` });
    }
    if (row.rate.status === "present" && row.rate.value !== null && row.rate.value <= 0) {
      issues.push({ ...at, code: "RATE_NOT_POSITIVE", severity: "blocking", field: "rate", message: `Selling rate for ${label} must be greater than zero.` });
    }
    for (const { key, label: fieldLabel } of OPTIONAL_ROW_FIELDS) {
      if (row[key].status === "unclear") {
        issues.push({ ...at, code: "VALUE_UNCLEAR", severity: "blocking", field: key, message: `${fieldLabel} for ${label} is unclear. Correct it or mark it as missing / not applicable.` });
      }
    }
  });

  // Same product + unit twice for one retailer is usually a copying mistake.
  const seenRows = new Set<string>();
  for (const row of state.rows) {
    if (row.groupId === null || !row.productName.value || !row.unit.value) continue;
    const key = `${row.groupId}|${normaliseName(row.productName.value)}|${row.unit.value}`;
    if (seenRows.has(key)) {
      issues.push({ rowId: row.id, groupId: row.groupId, code: "DUPLICATE_PRODUCT_ROW", severity: "warning", field: "productName", message: `"${row.productName.value}" (${row.unit.value}) appears twice for the same retailer.` });
    }
    seenRows.add(key);
  }

  return issues;
}

function pushRequired(
  issues: Issue[],
  field: Field<unknown>,
  at: { rowId: string; groupId?: string },
  key: RowFieldKey,
  codes: { missing: [Issue["code"], string]; unclear: [Issue["code"], string] },
) {
  if (field.status === "missing" || field.status === "not_applicable") {
    issues.push({ ...at, code: codes.missing[0], severity: "blocking", field: key, message: codes.missing[1] });
  } else if (field.status === "unclear") {
    issues.push({ ...at, code: codes.unclear[0], severity: "blocking", field: key, message: codes.unclear[1] });
  }
}

export function hasBlocking(issues: Issue[]): boolean {
  return issues.some((i) => i.severity === "blocking");
}
