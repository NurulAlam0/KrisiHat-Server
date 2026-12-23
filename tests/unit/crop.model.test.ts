import test from "node:test";
import assert from "node:assert/strict";
import { CropModel } from "../../src/modules/crops/crop.model";
import { CROP_CATEGORIES } from "../../src/types/enums";
import { expectValidationError } from "../helpers/validation";

function validCrop(): Record<string, unknown> {
  return {
    name: "Himsagar Mango",
    category: "Fruit",
    image: "https://example.com/himsagar.jpg",
    season: "May to July",
    description: "Sweet seasonal mango from Rajshahi.",
  };
}

test("crop: valid document applies defaults and trims strings", async () => {
  const crop = new CropModel({
    ...validCrop(),
    name: "  Himsagar Mango  ",
    season: "  May to July ",
  });
  await crop.validate();
  assert.equal(crop.name, "Himsagar Mango");
  assert.equal(crop.season, "May to July");
  assert.equal(crop.isActive, true);
});

test("crop: all six categories are accepted", async () => {
  assert.deepEqual([...CROP_CATEGORIES], [
    "Fruit",
    "Vegetable",
    "Rice & Grain",
    "Fish",
    "Honey & Dairy",
    "Spice",
  ]);
  for (const category of CROP_CATEGORIES) {
    const crop = new CropModel({ ...validCrop(), category });
    await crop.validate();
    assert.equal(crop.category, category);
  }
});

test("crop: invalid category is rejected", async () => {
  for (const category of ["fruit", "Meat", "Grains", ""]) {
    await expectValidationError(new CropModel({ ...validCrop(), category }), "category");
  }
});

test("crop: required fields are enforced", async () => {
  for (const field of ["name", "category", "image", "season", "description"] as const) {
    const data = validCrop();
    delete data[field];
    await expectValidationError(new CropModel(data), field);
  }
});

test("crop: isActive can be set to false", async () => {
  const crop = new CropModel({ ...validCrop(), isActive: false });
  await crop.validate();
  assert.equal(crop.isActive, false);
});
