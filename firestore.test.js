const {
  initializeTestEnvironment,
  assertFails,
  assertSucceeds,
} = require("@firebase/rules-unit-testing");
const { test, before, after, beforeEach } = require("node:test");
const fs = require("node:fs");

let testEnv;
const PROJECT_ID = process.env.GCP_PROJECT || "demo-no-project";
const ALICE_UID = "alice_123";
const BOB_UID = "bob_456";

const [emulatorHost, emulatorPortStr] = (
  process.env.FIRESTORE_EMULATOR_HOST || "127.0.0.1:8085"
).split(":");
const emulatorPort = parseInt(emulatorPortStr, 10);

before(async () => {
  const rules = fs.readFileSync("./firestore.rules", "utf8");
  testEnv = await initializeTestEnvironment({
    projectId: PROJECT_ID,
    firestore: {
      rules,
      host: emulatorHost,
      port: emulatorPort,
    },
  });
});

after(async () => {
  if (testEnv) {
    await testEnv.cleanup();
  }
});

beforeEach(async () => {
  if (testEnv) {
    await testEnv.clearFirestore();
  }
});

test("Unauthenticated user cannot read or write any workspace document", async () => {
  const unauthDb = testEnv.unauthenticatedContext().firestore();
  const past = new Date(Date.now() - 10000);

  await assertFails(unauthDb.collection("users").doc(ALICE_UID).get());
  await assertFails(unauthDb.collection("users").doc(ALICE_UID).collection("collections").get());
  await assertFails(unauthDb.collection("users").doc(ALICE_UID).collection("savedColors").get());
  await assertFails(unauthDb.collection("users").doc(ALICE_UID).collection("savedPalettes").get());
  await assertFails(
    unauthDb.collection("users").doc(ALICE_UID).collection("savedColors").doc("c1").set({
      userId: ALICE_UID,
      name: "Cobalt",
      hex: "#1D4ED8",
      createdAt: past,
      updatedAt: past,
    })
  );
});

test("Owner can create and update user profile; cross-user and ghost-field writes fail", async () => {
  const aliceDb = testEnv.authenticatedContext(ALICE_UID).firestore();
  const bobDb = testEnv.authenticatedContext(BOB_UID).firestore();
  const created = new Date(Date.now() - 10000);

  // Valid Kotlin-mirrored profile creation (no `id` field)
  await assertSucceeds(
    aliceDb.collection("users").doc(ALICE_UID).set({
      userId: ALICE_UID,
      displayName: "Alice Designer",
      email: "alice@example.com",
      bio: "UI & colour systems",
      createdAt: created,
      updatedAt: created,
    })
  );

  // Partial update preserves immutable createdAt & userId
  await assertSucceeds(
    aliceDb.collection("users").doc(ALICE_UID).update({
      displayName: "Alice Studio",
      bio: "Color lead",
      updatedAt: new Date(Date.now() - 1000),
    })
  );

  // Cross-user read & write denied (PII isolation)
  await assertFails(bobDb.collection("users").doc(ALICE_UID).get());
  await assertFails(bobDb.collection("users").doc(ALICE_UID).update({ displayName: "Hijack" }));

  // Listing /users is always denied
  await assertFails(aliceDb.collection("users").get());

  // Shadow update with ghost field rejected
  await assertFails(
    aliceDb.collection("users").doc(ALICE_UID).update({
      isAdmin: true,
      updatedAt: new Date(Date.now() - 500),
    })
  );

  // Future timestamp rejected
  await assertFails(
    aliceDb.collection("users").doc(ALICE_UID).update({
      displayName: "Time Traveler",
      updatedAt: new Date(Date.now() + 60000),
    })
  );
});

test("Collections CRUD enforces ownership, bounds, and immutability", async () => {
  const aliceDb = testEnv.authenticatedContext(ALICE_UID).firestore();
  const bobDb = testEnv.authenticatedContext(BOB_UID).firestore();
  const created = new Date(Date.now() - 10000);

  await assertSucceeds(
    aliceDb.collection("users").doc(ALICE_UID).collection("collections").doc("col_brand").set({
      userId: ALICE_UID,
      name: "Autumn Brand",
      description: "Warm neutrals and terracotta",
      createdAt: created,
      updatedAt: created,
    })
  );

  // List works on owner's subcollection without resource.data filters
  await assertSucceeds(aliceDb.collection("users").doc(ALICE_UID).collection("collections").get());
  await assertFails(bobDb.collection("users").doc(ALICE_UID).collection("collections").get());

  // Rename collection (partial update)
  await assertSucceeds(
    aliceDb.collection("users").doc(ALICE_UID).collection("collections").doc("col_brand").update({
      name: "Autumn Refresh",
      description: "Updated studio tokens",
      updatedAt: new Date(Date.now() - 1000),
    })
  );

  // Reject mutating createdAt
  await assertFails(
    aliceDb.collection("users").doc(ALICE_UID).collection("collections").doc("col_brand").update({
      createdAt: new Date(Date.now() - 500),
      updatedAt: new Date(Date.now() - 500),
    })
  );

  // Reject including @DocumentId `id` field on create
  await assertFails(
    aliceDb.collection("users").doc(ALICE_UID).collection("collections").doc("col_bad").set({
      id: "col_bad",
      userId: ALICE_UID,
      name: "Invalid",
      createdAt: created,
      updatedAt: created,
    })
  );

  // Reject empty or oversized name
  await assertFails(
    aliceDb.collection("users").doc(ALICE_UID).collection("collections").doc("col_empty").set({
      userId: ALICE_UID,
      name: "",
      createdAt: created,
      updatedAt: created,
    })
  );
  await assertFails(
    aliceDb.collection("users").doc(ALICE_UID).collection("collections").doc("col_long").set({
      userId: ALICE_UID,
      name: "A".repeat(61),
      createdAt: created,
      updatedAt: created,
    })
  );

  // Owner can delete; Bob cannot
  await assertFails(
    bobDb.collection("users").doc(ALICE_UID).collection("collections").doc("col_brand").delete()
  );
  await assertSucceeds(
    aliceDb.collection("users").doc(ALICE_UID).collection("collections").doc("col_brand").delete()
  );
});

test("Saved colors enforce hex format, collection existence, and owner isolation", async () => {
  const aliceDb = testEnv.authenticatedContext(ALICE_UID).firestore();
  const bobDb = testEnv.authenticatedContext(BOB_UID).firestore();
  const created = new Date(Date.now() - 10000);

  // Seed parent collection for relational check
  await assertSucceeds(
    aliceDb.collection("users").doc(ALICE_UID).collection("collections").doc("col_1").set({
      userId: ALICE_UID,
      name: "Living Room",
      createdAt: created,
      updatedAt: created,
    })
  );

  // Valid unorganized colour (collectionId = "")
  await assertSucceeds(
    aliceDb.collection("users").doc(ALICE_UID).collection("savedColors").doc("color_1").set({
      userId: ALICE_UID,
      name: "Studio Slate",
      hex: "#334155",
      notes: "Navbar accent",
      collectionId: "",
      createdAt: created,
      updatedAt: created,
    })
  );

  // Move colour to existing collection
  await assertSucceeds(
    aliceDb.collection("users").doc(ALICE_UID).collection("savedColors").doc("color_1").update({
      collectionId: "col_1",
      updatedAt: new Date(Date.now() - 1000),
    })
  );

  // Reject orphaned non-existent collection reference
  await assertFails(
    aliceDb.collection("users").doc(ALICE_UID).collection("savedColors").doc("color_orphan").set({
      userId: ALICE_UID,
      name: "Orphan",
      hex: "#FF5500",
      collectionId: "missing_col",
      createdAt: created,
      updatedAt: created,
    })
  );

  // Reject invalid hex code
  await assertFails(
    aliceDb.collection("users").doc(ALICE_UID).collection("savedColors").doc("color_bad_hex").set({
      userId: ALICE_UID,
      name: "Bad Hex",
      hex: "334155",
      createdAt: created,
      updatedAt: created,
    })
  );

  // Cross-user read/list denied
  await assertFails(bobDb.collection("users").doc(ALICE_UID).collection("savedColors").get());
  await assertFails(
    bobDb.collection("users").doc(ALICE_UID).collection("savedColors").doc("color_1").get()
  );
});

test("Saved palettes enforce bounded hexCodes list, harmonyMode, and isolation", async () => {
  const aliceDb = testEnv.authenticatedContext(ALICE_UID).firestore();
  const created = new Date(Date.now() - 10000);

  await assertSucceeds(
    aliceDb.collection("users").doc(ALICE_UID).collection("savedPalettes").doc("pal_1").set({
      userId: ALICE_UID,
      name: "Editorial Studio",
      hexCodes: ["#1C1C1E", "#F5F5F7", "#0A84FF", "#30D158"],
      harmonyMode: "Custom",
      notes: "Homepage tokens",
      collectionId: "",
      createdAt: created,
      updatedAt: created,
    })
  );

  // Empty hexCodes rejected
  await assertFails(
    aliceDb.collection("users").doc(ALICE_UID).collection("savedPalettes").doc("pal_empty").set({
      userId: ALICE_UID,
      name: "Empty",
      hexCodes: [],
      harmonyMode: "Random",
      createdAt: created,
      updatedAt: created,
    })
  );

  // Oversized hexCodes (>12) rejected
  await assertFails(
    aliceDb.collection("users").doc(ALICE_UID).collection("savedPalettes").doc("pal_big").set({
      userId: ALICE_UID,
      name: "Too Big",
      hexCodes: Array(13).fill("#112233"),
      harmonyMode: "Random",
      createdAt: created,
      updatedAt: created,
    })
  );

  // Invalid first hex rejected
  await assertFails(
    aliceDb.collection("users").doc(ALICE_UID).collection("savedPalettes").doc("pal_bad").set({
      userId: ALICE_UID,
      name: "Bad Hex",
      hexCodes: ["not-a-hex"],
      harmonyMode: "Random",
      createdAt: created,
      updatedAt: created,
    })
  );

  // List works for owner
  await assertSucceeds(aliceDb.collection("users").doc(ALICE_UID).collection("savedPalettes").get());
});
