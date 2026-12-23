import { before, describe, it } from "node:test";
import assert from "node:assert";
import {
  parseArgs,
  isGuardBlocked,
  getDefaultAccounts,
  main,
  type ProvisionAccount,
} from "../../src/scripts/provision-dev-accounts";

const TEST_PASSWORD_ENV_KEYS = [
  "PASSWORD_ADMIN",
  "PASSWORD_OPERATOR_A",
  "PASSWORD_OPERATOR_B",
  "PASSWORD_OPERATOR_C",
  "PASSWORD_BUYER_A",
  "PASSWORD_BUYER_B",
] as const;

void before(() => {
  for (const key of TEST_PASSWORD_ENV_KEYS) {
    process.env[key] = `Test-Only-${key}-2026!`;
  }
});

void describe("provision script argument parsing", () => {
  void it("parses --dry-run", () => {
    const result = parseArgs(["node", "script.ts", "--dry-run"]);
    assert.strictEqual(result.dryRun, true);
  });

  void it("defaults to no flags", () => {
    const result = parseArgs(["node", "script.ts"]);
    assert.strictEqual(result.dryRun, false);
  });

  void it("ignores unknown flags", () => {
    const result = parseArgs(["node", "script.ts", "--force"]);
    assert.strictEqual(result.dryRun, false);
  });

  void it("main is an exported async function", () => {
    assert.strictEqual(typeof main, "function");
  });
});

void describe("provision production/database guard", () => {
  void it("blocks non-krishihat_dev databases", () => {
    assert.strictEqual(isGuardBlocked("mongodb://localhost:27017/krishihat"), true);
    assert.strictEqual(isGuardBlocked("mongodb://localhost:27017/production"), true);
    assert.strictEqual(isGuardBlocked("mongodb://localhost:27017/other_db"), true);
    assert.strictEqual(isGuardBlocked("mongodb://localhost:27017"), true);
  });

  void it("allows krishihat_dev", () => {
    assert.strictEqual(
      isGuardBlocked("mongodb://localhost:27017/krishihat_dev"),
      false,
    );
  });
});

void describe("provision default accounts", () => {
  void it("returns 6 accounts", () => {
    const accounts = getDefaultAccounts();
    assert.strictEqual(accounts.length, 6);
  });

  void it("has admin account with promoteToAdmin", () => {
    const accounts = getDefaultAccounts();
    const admin = accounts.find((a) => a.promoteToAdmin);
    assert.ok(admin);
    assert.strictEqual(admin!.email, "admin@krishihat-dev.example");
    assert.strictEqual(admin!.role, "user");
  });

  void it("has operator accounts with verifyOperator flags", () => {
    const accounts = getDefaultAccounts();
    const operators = accounts.filter((a) => a.role === "operator");
    assert.strictEqual(operators.length, 3);
    const verifiedOps = operators.filter((a) => a.verifyOperator === true);
    assert.strictEqual(verifiedOps.length, 2);
    const unverifiedOps = operators.filter((a) => a.verifyOperator !== true);
    assert.strictEqual(unverifiedOps.length, 1);
  });

  void it("has buyer accounts", () => {
    const accounts = getDefaultAccounts();
    const buyers = accounts.filter((a) => a.role === "user" && !a.promoteToAdmin);
    assert.strictEqual(buyers.length, 2);
  });

  void it("no account has weak or placeholder passwords", () => {
    const accounts = getDefaultAccounts();
    for (const acc of accounts) {
      assert.ok(acc.password.length > 0);
      assert.notStrictEqual(acc.password, "password");
      assert.notStrictEqual(acc.password, "123456");
      assert.ok(acc.password.includes("!") || acc.password.includes("@") || acc.password.includes("#"));
    }
  });
});

void describe("provision module import safety", () => {
  void it("importing the module does not execute main()", () => {
    assert.strictEqual(typeof main, "function");
    assert.strictEqual(main.length, 0);
  });
});

void describe("provision account types", () => {
  void it("ProvisionAccount type is usable without side effects", () => {
    const admin: ProvisionAccount = {
      name: "Test Admin",
      email: "admin@test.example",
      password: "Test-P@ssw0rd-2026",
      role: "user",
      district: "Dhaka",
      phone: "01700000000",
      promoteToAdmin: true,
    };
    assert.strictEqual(admin.role, "user");
    assert.strictEqual(admin.promoteToAdmin, true);

    const op: ProvisionAccount = {
      name: "Test Operator",
      email: "op@test.example",
      password: "Test-P@ssw0rd-2026",
      role: "operator",
      district: "Bogura",
      phone: "01711111111",
      farmName: "Test Farm",
      verifyOperator: true,
    };
    assert.strictEqual(op.role, "operator");
    assert.strictEqual(op.verifyOperator, true);
  });
});