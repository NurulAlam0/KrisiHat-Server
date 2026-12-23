import test from "node:test";
import assert from "node:assert/strict";
import { UserModel } from "../../src/modules/users/user.model";
import { PUBLIC_REGISTRATION_ROLES, USER_ROLES } from "../../src/types/enums";
import { expectValidationError } from "../helpers/validation";

function validUser(): Record<string, unknown> {
  return { name: "Ayesha Rahman", email: "Ayesha@Example.com" };
}

test("user: minimal valid document applies defaults, trims name and lowercases email", async () => {
  const user = new UserModel({ name: "  Ayesha Rahman  ", email: "  Ayesha@Example.COM " });
  await user.validate();
  assert.equal(user.name, "Ayesha Rahman");
  assert.equal(user.email, "ayesha@example.com");
  assert.equal(user.role, "user");
  assert.equal(user.isVerified, false);
  assert.equal(user.emailVerified, false);
  assert.equal(user.image, undefined);
  assert.equal(user.phone, undefined);
});

test("user: full profile and BetterAuth-compatible base fields validate", async () => {
  const user = new UserModel({
    name: "Karim Uddin",
    email: "karim@example.com",
    emailVerified: true,
    image: "https://example.com/avatar.png",
    role: "operator",
    phone: "01712345678",
    district: "Rajshahi",
    address: "Village Road, Rajshahi",
    farmName: "Karim Agro Farm",
    isVerified: true,
  });
  await user.validate();
  assert.equal(user.emailVerified, true);
  assert.equal(user.isVerified, true);
  assert.equal(user.role, "operator");
});

test("user: name and email are required", async () => {
  for (const field of ["name", "email"] as const) {
    const data = validUser();
    delete data[field];
    await expectValidationError(new UserModel(data), field);
  }
});

test("user: invalid email is rejected", async () => {
  for (const email of ["not-an-email", "missing@domain", "two@@example.com", "space in@example.com"]) {
    await expectValidationError(new UserModel({ ...validUser(), email }), "email");
  }
});

test("user: role accepts only user, operator or admin", async () => {
  assert.deepEqual([...USER_ROLES], ["user", "operator", "admin"]);
  for (const role of USER_ROLES) {
    const user = new UserModel({ ...validUser(), role });
    await user.validate();
    assert.equal(user.role, role);
  }
  for (const role of ["superadmin", "Admin", "buyer", ""]) {
    await expectValidationError(new UserModel({ ...validUser(), role }), "role");
  }
});

test("user: public registration roles exclude admin", () => {
  assert.deepEqual([...PUBLIC_REGISTRATION_ROLES], ["user", "operator"]);
  assert.equal((PUBLIC_REGISTRATION_ROLES as readonly string[]).includes("admin"), false);
});

test("user: booleans follow their defaults and allow explicit values", async () => {
  const defaults = new UserModel(validUser());
  await defaults.validate();
  assert.equal(defaults.isVerified, false);
  assert.equal(defaults.emailVerified, false);

  const verified = new UserModel({ ...validUser(), isVerified: true, emailVerified: true });
  await verified.validate();
  assert.equal(verified.isVerified, true);
  assert.equal(verified.emailVerified, true);
});
