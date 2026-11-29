import { strict as assert } from "node:assert";
import { createChatWakeEndpoint } from "./handler.ts";

// Synthetic environment only: no deployed credentials, no FCM sender, no accounts.
const env = {
  url: "https://project.example.invalid",
  secretKeys: { default: ["sb", "secret", "placeholder"].join("_") },
  publishableKeys: { default: "sb_publishable_placeholder" },
  jwks: { keys: [] },
};

function assertCors(response: Response) {
  assert.equal(response.headers.get("access-control-allow-origin"), "*");
  assert.equal(response.headers.get("access-control-allow-credentials"), null);
  const methods = (response.headers.get("access-control-allow-methods") ?? "").split(",").map((x) => x.trim());
  assert.deepEqual(methods.sort(), ["GET", "OPTIONS", "POST"]);
  const allowed = (response.headers.get("access-control-allow-headers") ?? "").split(",").map((x) => x.trim().toLowerCase());
  for (const header of ["authorization", "apikey", "content-type", "x-client-info"]) {
    assert(allowed.includes(header), `Missing CORS request header ${header}`);
  }
}

Deno.test("browser preflight is answered instead of 405", async () => {
  const endpoint = createChatWakeEndpoint(env);
  for (const origin of ["https://findbackapp.social", "https://localhost:5173"]) {
    const response = await endpoint(new Request("https://example.invalid", {
      method: "OPTIONS",
      headers: { origin, "access-control-request-method": "POST", "access-control-request-headers": "authorization,content-type" },
    }));
    assert.equal(response.status, 204);
    assertCors(response);
    assert.equal(await response.text(), "");
    assert.ok(Number(response.headers.get("access-control-max-age")) > 0);
  }
});

Deno.test("a non-POST method still fails closed but carries CORS", async () => {
  const endpoint = createChatWakeEndpoint(env);
  const response = await endpoint(new Request("https://example.invalid", { method: "GET" }));
  assert.equal(response.status, 405);
  assertCors(response);
  assert.deepEqual(await response.json(), { error: "Method not allowed" });
});

Deno.test("preflight never touches the wake queue or FCM configuration", async () => {
  let calls = 0;
  const endpoint = createChatWakeEndpoint(env);
  const original = globalThis.fetch;
  // Any outbound call during a preflight would mean the handler did real work.
  globalThis.fetch = (() => { calls++; return Promise.reject(Error("unexpected transport")); }) as typeof fetch;
  try {
    await endpoint(new Request("https://example.invalid", { method: "OPTIONS" }));
  } finally {
    globalThis.fetch = original;
  }
  assert.equal(calls, 0);
});

Deno.test("revoked wake caller is denied through USER device admission before the service claim",async()=>{
  const id="00000000-0000-4000-8000-000000000001";
  const key=await crypto.subtle.generateKey({name:"ECDSA",namedCurve:"P-256"},true,["sign","verify"]);
  const publicKey=await crypto.subtle.exportKey("jwk",key.publicKey); Object.assign(publicKey,{kid:"synthetic",alg:"ES256",use:"sig"});
  const b64=(bytes:Uint8Array)=>btoa(String.fromCharCode(...bytes)).replaceAll("+","-").replaceAll("/","_").replaceAll("=","");
  const text=(value:object)=>b64(new TextEncoder().encode(JSON.stringify(value)));
  const signing=`${text({alg:"ES256",kid:"synthetic"})}.${text({sub:id,session_id:id,role:"authenticated",exp:Math.floor(Date.now()/1000)+3600})}`;
  const token=`${signing}.${b64(new Uint8Array(await crypto.subtle.sign({name:"ECDSA",hash:"SHA-256"},key.privateKey,new TextEncoder().encode(signing))))}`;
  const originalFetch=globalThis.fetch, originalEnv=Deno.env.get; let admissions=0,claims=0;
  Deno.env.get=(name)=>name==="FCM_PROJECT_ID"?"synthetic-project":name==="FIREBASE_SERVICE_ACCOUNT_JSON"?"{}":undefined;
  globalThis.fetch=(input,init)=>{
    const req=new Request(input,init),path=new URL(req.url).pathname;
    if(path.endsWith("findback_device_admission")) { admissions++; assert.equal(req.headers.get("authorization"),`Bearer ${token}`);
      return Promise.resolve(Response.json({code:"42501",message:"Device unavailable"},{status:403})); }
    if(path.endsWith("findback_claim_chat_external_wakes_for_message")) { claims++; return Promise.resolve(Response.json([])); }
    throw Error("Unexpected synthetic route");
  };
  try {
    const response=await createChatWakeEndpoint({...env,jwks:{keys:[publicKey]}})(new Request("https://example.invalid",{
      method:"POST",headers:{authorization:`Bearer ${token}`,"content-type":"application/json"},body:JSON.stringify({message_id:id})}));
    assert.equal(response.status,503); assert.equal(admissions,1); assert.equal(claims,0); assertCors(response);
  } finally {globalThis.fetch=originalFetch;Deno.env.get=originalEnv;}
});

/**
 * A synthetic session JWT and the JWKS the wrapper verifies it with. Generated
 * per test: no deployed token, no shared key material.
 */
async function session(id: string) {
  const key = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const publicKey = await crypto.subtle.exportKey("jwk", key.publicKey);
  Object.assign(publicKey, { kid: "synthetic", alg: "ES256", use: "sig" });
  const b64 = (bytes: Uint8Array) =>
    btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
  const text = (value: object) => b64(new TextEncoder().encode(JSON.stringify(value)));
  const signing = `${text({ alg: "ES256", kid: "synthetic" })}.${
    text({ sub: id, session_id: id, role: "authenticated", exp: Math.floor(Date.now() / 1000) + 3600 })
  }`;
  const signature = b64(
    new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key.privateKey, new TextEncoder().encode(signing))),
  );
  return { token: `${signing}.${signature}`, publicKey };
}

/** Fires one authenticated POST at the endpoint with a stubbed transport. */
async function wakeRequest(
  id: string,
  route: (path: string) => Promise<Response>,
) {
  const { token, publicKey } = await session(id);
  const originalFetch = globalThis.fetch, originalEnv = Deno.env.get;
  Deno.env.get = (name) =>
    name === "FCM_PROJECT_ID" ? "synthetic-project" : name === "FIREBASE_SERVICE_ACCOUNT_JSON" ? "{}" : undefined;
  globalThis.fetch = (input, init) => route(new URL(new Request(input, init).url).pathname);
  try {
    const response = await createChatWakeEndpoint({ ...env, jwks: { keys: [publicKey] } })(
      new Request("https://example.invalid", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ message_id: id }),
      }),
    );
    return response;
  } finally {
    globalThis.fetch = originalFetch;
    Deno.env.get = originalEnv;
  }
}

Deno.test("a message with nothing left to wake answers zero counts", async () => {
  const id = "00000000-0000-4000-8000-000000000010";
  let claims = 0;
  const response = await wakeRequest(id, (path) => {
    if (path.endsWith("findback_device_admission")) return Promise.resolve(Response.json({ accountId: id }));
    if (path.endsWith("findback_claim_chat_external_wakes_for_message")) {
      claims += 1;
      return Promise.resolve(Response.json([]));
    }
    throw Error(`Unexpected synthetic route ${path}`);
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { claimed: 0, sent: 0, failed: 0 });
  assertCors(response);
  // A duplicate wake is suppressed by the claim itself: one ask, no send.
  assert.equal(claims, 1);
});

Deno.test("a claim failure answers 503 instead of a zero-count success", async () => {
  const id = "00000000-0000-4000-8000-000000000011";
  const response = await wakeRequest(id, (path) => {
    if (path.endsWith("findback_device_admission")) return Promise.resolve(Response.json({ accountId: id }));
    if (path.endsWith("findback_claim_chat_external_wakes_for_message")) {
      return Promise.resolve(Response.json({ message: "claim unavailable" }, { status: 503 }));
    }
    throw Error(`Unexpected synthetic route ${path}`);
  });
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { error: "Unavailable" });
  assertCors(response);
});
