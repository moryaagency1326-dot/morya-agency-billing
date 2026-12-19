
require("express-async-errors");
const express = require("express");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const app = express();
const PORT = Number(process.env.PORT || 3000);
// Local development: data.json stays beside server.js. Render: set DATA_DIR=/var/data
// and attach a Persistent Disk mounted at /var/data.
const DATA_DIR = path.resolve(process.env.DATA_DIR || __dirname);
fs.mkdirSync(DATA_DIR, { recursive: true });
const DATA_FILE = path.join(DATA_DIR, "data.json");
// One-time migration for an older deployment that stored data.json beside server.js.
const LEGACY_DATA_FILE = path.join(__dirname, "data.json");
if (DATA_FILE !== LEGACY_DATA_FILE && !fs.existsSync(DATA_FILE) && fs.existsSync(LEGACY_DATA_FILE)) {
  fs.copyFileSync(LEGACY_DATA_FILE, DATA_FILE);
  console.log(`Migrated existing data.json to ${DATA_FILE}`);
}
const customerSessions = new Map();
const adminSessions = new Set();
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || "8057";
const RETAIL_PASSWORD = process.env.RETAIL_PASSWORD || "2626";

app.use(express.json({limit:"10mb"}));
app.use((req,res,next)=>{res.setHeader("X-Content-Type-Options","nosniff");next();});
app.use(express.static(path.join(__dirname, "public")));
app.post("/api/admin/login",async (req,res)=>{
  if(String(req.body.password||"")!==ADMIN_PASSWORD) return res.status(401).json({error:"Incorrect admin password."});
  const token=crypto.randomBytes(32).toString("hex"); adminSessions.add(token); res.json({token});
});
app.post("/api/retail/login",async (req,res)=>{
  if(String(req.body.password||"")!==RETAIL_PASSWORD) return res.status(401).json({error:"Incorrect retail billing password."});
  const token=crypto.randomBytes(32).toString("hex"); adminSessions.add(token); res.json({token});
});
app.post("/api/admin/logout",async (req,res)=>{adminSessions.delete(String(req.headers["x-admin-token"]||""));res.json({ok:true});});
app.use((req,res,next)=>{
  const p=req.path;
  const protectedRoute = p.startsWith("/api/admin/") ||
    ["POST /api/products","POST /api/customers","GET /api/invoices","PUT /api/settings"].includes(`${req.method} ${p}`) ||
    ((req.method==="PUT" || req.method==="DELETE") && (p.startsWith("/api/products/") || p.startsWith("/api/customers/"))) ||
    ((req.method==="PUT" || req.method==="DELETE") && p.startsWith("/api/invoices/")) ||
    (req.method==="GET" && p==="/api/deleted-invoices") ||
    (req.method==="DELETE" && p.startsWith("/api/deleted-invoices/"));
  if(protectedRoute){const token=String(req.headers["x-admin-token"]||"");if(!adminSessions.has(token))return res.status(401).json({error:"Admin login required."});}
  if(req.method==="POST" && p==="/api/invoices" && req.body.adminBilling===true){const token=String(req.headers["x-admin-token"]||"");if(!adminSessions.has(token))return res.status(401).json({error:"Admin login required for Admin Billing."});}
  next();
});

const SUPABASE_URL = String(process.env.SUPABASE_URL || "").replace(/\/$/, "");
const SUPABASE_SERVICE_ROLE_KEY = String(process.env.SUPABASE_SERVICE_ROLE_KEY || "");
const USE_SUPABASE = !!(SUPABASE_URL && SUPABASE_SERVICE_ROLE_KEY);
if ((SUPABASE_URL && !SUPABASE_SERVICE_ROLE_KEY) || (!SUPABASE_URL && SUPABASE_SERVICE_ROLE_KEY)) { throw new Error("Set both SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY, or leave both unset for local JSON mode."); }
const SUPABASE_TABLE = "app_state";
const SUPABASE_STORAGE_BUCKET = String(process.env.SUPABASE_STORAGE_BUCKET || "product-images").trim();

// Serialize mutating API requests. Each handler reads the current JSONB state,
// changes it, and writes the complete state back. Without a request-level queue,
// concurrent requests can contend for the same app_state row and overwrite one
// another. Holding the queue until the response finishes also serializes the
// read-modify-write portion, not just the final HTTP request.
let mutationQueue = Promise.resolve();
const QUEUE_EXEMPT_PATHS = new Set([
  "/api/admin/login", "/api/retail/login", "/api/admin/logout", "/api/auth/logout"
]);
app.use(async (req, res, next) => {
  const isMutation = ["POST", "PUT", "PATCH", "DELETE"].includes(req.method);
  if (!USE_SUPABASE || !req.path.startsWith("/api/") || !isMutation || QUEUE_EXEMPT_PATHS.has(req.path)) {
    return next();
  }

  const previous = mutationQueue;
  let release;
  mutationQueue = new Promise(resolve => { release = resolve; });
  await previous;

  let released = false;
  const finishQueue = () => {
    if (released) return;
    released = true;
    release();
  };
  res.once("finish", finishQueue);
  res.once("close", finishQueue);
  next();
});

function emptyData(){
  return {products:[], customers:[], invoices:[], deletedInvoices:[], settings:{lowStockThreshold:5}};
}
function normalizeData(d){
  d = d && typeof d === "object" ? d : emptyData();
  d.products ||= []; d.customers ||= []; d.invoices ||= []; d.deletedInvoices ||= [];
  d.settings ||= {lowStockThreshold:5};
  d.settings.lowStockThreshold = Number(d.settings.lowStockThreshold ?? 5);
  return d;
}
async function supabaseRequest(method, query="", body=null, table=SUPABASE_TABLE){
  const headers = { apikey: SUPABASE_SERVICE_ROLE_KEY, Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`, "Content-Type":"application/json" };
  if(method === "POST" || method === "PATCH") headers.Prefer = "resolution=merge-duplicates,return=minimal";
  const response = await fetch(`${SUPABASE_URL}/rest/v1/${table}${query}`, {method, headers, body: body ? JSON.stringify(body) : undefined});
  if(!response.ok){ const detail = await response.text(); throw new Error(`Supabase ${method} failed (${response.status}): ${detail.slice(0,500)}`); }
  if(response.status === 204 || method !== "GET") return null;
  return response.json();
}
// Cache the Supabase JSONB state in this Node process. On first page load the
// browser requests products/customers/invoices/settings together; without
// single-flight caching that can trigger several identical large JSONB reads.
const DATA_CACHE_TTL_MS = 30_000;
let dataCache = null;
let dataCacheAt = 0;
let dataReadInFlight = null;

function cloneData(value){
  return JSON.parse(JSON.stringify(value));
}

async function readData(){
  if(USE_SUPABASE){
    const now = Date.now();
    if(dataCache && (now - dataCacheAt) < DATA_CACHE_TTL_MS){
      return cloneData(dataCache);
    }
    // Coalesce simultaneous initial/expired reads into one Supabase request.
    if(!dataReadInFlight){
      dataReadInFlight = (async () => {
        const [stateRows, productRows] = await Promise.all([
          supabaseRequest("GET", "?id=eq.1&select=data"),
          supabaseRequest("GET", "?select=data", null, "app_products")
        ]);
        let state;
        if(stateRows && stateRows.length) {
          state = normalizeData(stateRows[0].data);
        } else {
          state = emptyData();
          const initialState = {...state};
          delete initialState.products;
          await supabaseRequest("POST", "?on_conflict=id", [{id:1,data:initialState}]);
        }
        // Products are stored as individual rows, so saving one product does not
        // rewrite the entire billing database JSON document.
        state.products = (productRows || []).map(row => row.data).filter(Boolean);
        return state;
      })();
    }
    try {
      const fresh = await dataReadInFlight;
      dataCache = cloneData(fresh);
      dataCacheAt = Date.now();
      return cloneData(dataCache);
    } finally {
      dataReadInFlight = null;
    }
  }
  try { return normalizeData(JSON.parse(fs.readFileSync(DATA_FILE, "utf8"))); }
  catch { return emptyData(); }
}
async function writeData(d){
  d = normalizeData(d);
  if(USE_SUPABASE){
    // Keep product records independent. Only changed/new products are upserted;
    // removed products are deleted individually. This avoids repeatedly sending
    // every product and image whenever a single product is saved.
    const previousProducts = new Map((dataCache?.products || []).map(p => [String(p.id), p]));
    const nextProducts = new Map((d.products || []).map(p => [String(p.id), p]));
    const changedProducts = [];
    for (const [productId, product] of nextProducts) {
      const previous = previousProducts.get(productId);
      if (!previous || JSON.stringify(previous) !== JSON.stringify(product)) {
        changedProducts.push({id: productId, data: product});
      }
    }
    if (changedProducts.length) {
      await supabaseRequest("POST", "?on_conflict=id", changedProducts, "app_products");
    }
    for (const productId of previousProducts.keys()) {
      if (!nextProducts.has(productId)) {
        await supabaseRequest("DELETE", `?id=eq.${encodeURIComponent(productId)}`, null, "app_products");
      }
    }
    const stateOnly = {...d};
    delete stateOnly.products;
    await supabaseRequest("POST", "?on_conflict=id", [{id:1,data:stateOnly}]);
    // Publish cache only after every database operation succeeds.
    dataCache = cloneData(d);
    dataCacheAt = Date.now();
    return;
  }
  const tempFile = DATA_FILE + ".tmp";
  fs.writeFileSync(tempFile, JSON.stringify(d, null, 2), "utf8");
  fs.renameSync(tempFile, DATA_FILE);
}

function id(prefix){
  return prefix + "-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2,7);
}
function num(v){ const n=Number(v); return Number.isFinite(n) ? n : 0; }
function round(v){ return Math.round((num(v)+Number.EPSILON)*100)/100; }
function todayISO(){ return new Date().toISOString().slice(0,10); }
function addDaysISO(dateStr, days){ const d=new Date(String(dateStr||todayISO())+"T00:00:00"); d.setDate(d.getDate()+days); return d.toISOString().slice(0,10); }

function normalizeProduct(p){
  const out = {
    id:p.id || id("P"),
    name:String(p.name||"").trim(),
    hsn:String(p.hsn||"").trim(),
    batchNo:String(p.batchNo||"").trim(),
    barcode:String(p.barcode||"").trim(),
    retailRate:(p.retailRate===undefined || p.retailRate===null || String(p.retailRate).trim()==="") ? round(p.rate) : round(p.retailRate),
    expiryDate:String(p.expiryDate||""),
    manufacturingDate:String(p.manufacturingDate||""),
    mrp:round(p.mrp),
    rate:round(p.rate),
    purchaseRate:round(p.purchaseRate),
    category:String(p.category||"").trim(),
    company:String(p.company||"").trim(),
    tax:round(p.tax),
    stock:num(p.stock),
    unit:String(p.unit||"piece"),
    image:String(p.image||"").trim(),
  };
  if (!out.name) throw new Error("Product name is required.");
  if (out.manufacturingDate && out.expiryDate && out.manufacturingDate > out.expiryDate)
    throw new Error("Manufacturing date must be before expiry date.");
  return out;
}

function snapshotItems(data, items, allowOverrides=false){
  if (!Array.isArray(items) || !items.length) throw new Error("Add at least one product.");
  return items.map(x=>{
    const p = data.products.find(q=>q.id===x.productId);
    if (!p) throw new Error("Product not found: " + (x.productId||""));
    const qty = Math.max(0.001, Math.round(num(x.qty)*1000)/1000);
    return {
      productId:p.id, name:p.name, hsn:p.hsn, batchNo:p.batchNo, purchaseRate:num(p.purchaseRate),
      expiryDate:p.expiryDate, manufacturingDate:p.manufacturingDate, image:p.image, unit:p.unit,
      mrp:allowOverrides && Object.prototype.hasOwnProperty.call(x,"mrp") ? Math.max(0,num(x.mrp)) : num(p.mrp),
      rate:allowOverrides && Object.prototype.hasOwnProperty.call(x,"rate") ? Math.max(0,num(x.rate)) : num(p.rate),
      tax:x.free===true ? 0 : (allowOverrides && Object.prototype.hasOwnProperty.call(x,"tax") ? Math.max(0,num(x.tax)) : num(p.tax)), qty,
      discount:round(Math.max(0,num(x.discount))), amount:round(qty*(allowOverrides && Object.prototype.hasOwnProperty.call(x,"rate") ? Math.max(0,num(x.rate)) : num(p.rate)))
    };
  });
}

function totals(items, discount, delivery){
  const subtotal = round(items.reduce((s,i)=>s+num(i.amount),0));
  const disc = round(Math.max(0, num(discount)));
  const taxable = round(Math.max(0, subtotal-disc));
  const gst = round(items.reduce((s,i)=>s + (num(i.amount) * num(i.tax)/100),0));
  const del = round(Math.max(0,num(delivery)));
  return {
    subtotal, discount:disc, taxable, gst, delivery:del,
    grandTotal:round(taxable+gst+del),
    totalMrp:round(items.reduce((s,i)=>s + num(i.qty)*num(i.mrp),0))
  };
}

function validateCustomer(body){
  const name=String(body.customerName||body.name||"").trim();
  const address=String(body.address||"").trim();
  const mobile=String(body.mobile||"").trim();
  if(!name || !address || !mobile) throw new Error("Customer Name, Address and Mobile Number are required.");
  if(!/^\d{10}$/.test(mobile)) throw new Error("Mobile Number must contain exactly 10 digits.");
  return {name,address,mobile,gstin:String(body.gstin||"").trim()};
}

function applyStock(data, items, direction){
  for(const i of items){
    const p=data.products.find(q=>q.id===i.productId);
    if(p) p.stock = num(p.stock) + direction * num(i.qty);
  }
}

// Customer-facing product API deliberately omits purchaseRate.
app.get("/api/products",async (req,res)=>{try{res.json((await readData()).products.map(({purchaseRate,...p})=>p));}catch(e){res.status(500).json({error:e.message});}});
// Admin-only UI endpoint includes purchaseRate. This local app has no authentication; do not expose it to the public internet.
app.get("/api/admin/products",async (req,res)=>{try{res.json((await readData()).products);}catch(e){res.status(500).json({error:e.message});}});
app.post("/api/products",async (req,res)=>{
  try{
    const d=await readData();
    const p=normalizeProduct(req.body);
    p.id=id("P");
    d.products.push(p); await writeData(d); res.json(p);
  }catch(e){res.status(400).json({error:e.message});}
});
app.put("/api/products/:id",async (req,res)=>{
  try{
    const d=await readData(), idx=d.products.findIndex(p=>p.id===req.params.id);
    if(idx<0) return res.status(404).json({error:"Product not found."});
    const p=normalizeProduct({...d.products[idx],...req.body,id:req.params.id});
    d.products[idx]=p; await writeData(d); res.json(p);
  }catch(e){res.status(400).json({error:e.message});}
});
app.delete("/api/products/:id",async (req,res)=>{
  const d=await readData();
  d.products=d.products.filter(p=>p.id!==req.params.id);
  await writeData(d); res.json({ok:true});
});

// Admin-only, resumable migration of existing Base64 product images to Supabase Storage.
// Run in small batches so a large catalogue does not exceed the web request timeout.
app.post("/api/admin/products/migrate-images",async (req,res)=>{
  try{
    if(!USE_SUPABASE) return res.status(400).json({error:"Supabase is not configured on this server."});
    if(!SUPABASE_STORAGE_BUCKET) return res.status(400).json({error:"SUPABASE_STORAGE_BUCKET is empty."});
    const d=await readData();
    const total=d.products.length;
    const offset=Math.max(0,Math.min(total,Number.parseInt(req.query.offset||"0",10)||0));
    const limit=Math.max(1,Math.min(10,Number.parseInt(req.query.limit||"10",10)||10));
    const batch=d.products.slice(offset,offset+limit);
    let migrated=0, skipped=0;
    for(const product of batch){
      const image=String(product.image||"").trim();
      if(!image.startsWith("data:")) { skipped++; continue; }
      const match=image.match(/^data:([^;,]+)?;base64,([\\s\\S]+)$/i);
      if(!match) throw new Error("Unsupported image data format for product: "+String(product.name||product.id));
      const mime=match[1]||"application/octet-stream";
      const ext=({ "image/jpeg":"jpg", "image/jpg":"jpg", "image/png":"png", "image/webp":"webp", "image/gif":"gif" })[mime.toLowerCase()] || "bin";
      const safeId=String(product.id||"product").replace(/[^a-zA-Z0-9_-]/g,"_");
      const objectPath=safeId+"."+ext;
      const bytes=Buffer.from(match[2],"base64");
      const uploadUrl=`${SUPABASE_URL}/storage/v1/object/${encodeURIComponent(SUPABASE_STORAGE_BUCKET)}/${encodeURIComponent(objectPath)}`;
      const upload=await fetch(uploadUrl,{
        method:"POST",
        headers:{
          apikey:SUPABASE_SERVICE_ROLE_KEY,
          Authorization:`Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
          "Content-Type":mime,
          "Cache-Control":"max-age=31536000",
          "x-upsert":"true"
        },
        body:bytes
      });
      if(!upload.ok){
        const detail=await upload.text();
        throw new Error(`Storage upload failed for ${product.name||product.id} (${upload.status}): ${detail.slice(0,300)}`);
      }
      product.image=`${SUPABASE_URL}/storage/v1/object/public/${encodeURIComponent(SUPABASE_STORAGE_BUCKET)}/${encodeURIComponent(objectPath)}`;
      migrated++;
    }
    if(migrated) await writeData(d);
    const nextOffset=offset+batch.length;
    res.json({ok:true,total,offset,processed:batch.length,migrated,skipped,nextOffset,done:nextOffset>=total});
  }catch(e){
    res.status(500).json({error:e.message});
  }
});


function passwordHash(password, salt){ return crypto.scryptSync(String(password), salt, 64).toString("hex"); }
function safeCustomer(c){ return {id:c.id,name:c.name,address:c.address,mobile:c.mobile,gstin:c.gstin||""}; }
app.post("/api/auth/register",async (req,res)=>{
  try{
    const d=await readData(), c=validateCustomer({customerName:req.body.name,address:req.body.address,mobile:req.body.mobile,gstin:req.body.gstin}), password=String(req.body.password||"");
    if(password.length<6) throw new Error("Password must be at least 6 characters.");
    let user=d.customers.find(x=>x.mobile===c.mobile);
    if(user && user.passwordHash) throw new Error("This mobile number is already registered. Please log in.");
    if(user && String(user.name||"").trim().toLowerCase()!==c.name.toLowerCase()) throw new Error("This mobile number belongs to an existing customer record. Enter the same customer name or ask admin to verify it.");
    const salt=crypto.randomBytes(16).toString("hex");
    if(user) Object.assign(user,c,{passwordSalt:salt,passwordHash:passwordHash(password,salt)});
    else { user={id:id("C"),...c,passwordSalt:salt,passwordHash:passwordHash(password,salt)}; d.customers.push(user); }
    await writeData(d);
    const token=crypto.randomBytes(32).toString("hex"); customerSessions.set(token,user.id);
    res.json({token,customer:safeCustomer(user)});
  }catch(e){res.status(400).json({error:e.message});}
});
app.post("/api/auth/login",async (req,res)=>{
  const d=await readData(), mobile=String(req.body.mobile||"").trim(), password=String(req.body.password||"");
  const user=d.customers.find(x=>x.mobile===mobile && x.passwordHash && x.passwordSalt);
  if(!user || passwordHash(password,user.passwordSalt)!==user.passwordHash) return res.status(401).json({error:"Invalid mobile number or password. If this is an older customer record, register with this mobile first after admin updates it."});
  const token=crypto.randomBytes(32).toString("hex"); customerSessions.set(token,user.id);
  res.json({token,customer:safeCustomer(user)});
});
app.get("/api/auth/me",async (req,res)=>{
  const token=String(req.headers.authorization||"").replace(/^Bearer\s+/i,"");
  const userId=customerSessions.get(token), d=await readData(), user=d.customers.find(x=>x.id===userId);
  if(!user) return res.status(401).json({error:"Please log in."});
  res.json({customer:safeCustomer(user)});
});
app.post("/api/auth/logout",async (req,res)=>{const token=String(req.headers.authorization||"").replace(/^Bearer\s+/i,"");customerSessions.delete(token);res.json({ok:true});});
app.get("/api/customer/invoices",async (req,res)=>{
  const token=String(req.headers.authorization||"").replace(/^Bearer\s+/i,"");
  const userId=customerSessions.get(token); if(!userId) return res.status(401).json({error:"Please log in."});
  const d=await readData(), user=d.customers.find(x=>x.id===userId); if(!user) return res.status(401).json({error:"Please log in."});
  res.json(d.invoices.filter(inv=>inv.customer && inv.customer.mobile===user.mobile));
});
app.get("/api/invoices/lookup/:invoiceNo",async (req,res)=>{
  const d=await readData(), inv=d.invoices.find(x=>String(x.invoiceNo||"").toLowerCase()===String(req.params.invoiceNo||"").toLowerCase());
  if(!inv) return res.status(404).json({error:"Invoice not found."});
  res.json({invoiceNo:inv.invoiceNo,invoiceDate:inv.invoiceDate,dueDate:inv.dueDate,customer:inv.customer,adminBilling:!!inv.adminBilling});
});

app.get("/api/customers",async (req,res)=>{try{res.json((await readData()).customers.map(c=>({...safeCustomer(c),hasLogin:!!c.passwordHash})));}catch(e){res.status(500).json({error:e.message});}});
app.post("/api/admin/customers/:id/reset-password",async (req,res)=>{
  const password=String(req.body.password||"");if(password.length<6)return res.status(400).json({error:"Password must be at least 6 characters."});
  const d=await readData(),c=d.customers.find(x=>x.id===req.params.id);if(!c)return res.status(404).json({error:"Customer not found."});
  const salt=crypto.randomBytes(16).toString("hex");c.passwordSalt=salt;c.passwordHash=passwordHash(password,salt);await writeData(d);res.json({ok:true});
});
app.post("/api/customers",async (req,res)=>{
  try{
    const d=await readData(), c=validateCustomer(req.body);
    const found=d.customers.find(x=>x.id===req.body.id || (x.mobile===c.mobile && c.mobile));
    if(found) Object.assign(found,c);
    else { c.id=id("C"); d.customers.push(c); }
    await writeData(d); res.json(found||c);
  }catch(e){res.status(400).json({error:e.message});}
});
app.put("/api/customers/:id",async (req,res)=>{
  try{
    const d=await readData(), c=validateCustomer(req.body), x=d.customers.find(q=>q.id===req.params.id);
    if(!x) return res.status(404).json({error:"Customer not found."});
    Object.assign(x,c); await writeData(d); res.json(x);
  }catch(e){res.status(400).json({error:e.message});}
});
app.delete("/api/customers/:id",async (req,res)=>{
  const d=await readData(); d.customers=d.customers.filter(c=>c.id!==req.params.id); await writeData(d); res.json({ok:true});
});

app.get("/api/invoices",async (req,res)=>{try{res.json((await readData()).invoices);}catch(e){res.status(500).json({error:e.message});}});
app.post("/api/invoices",async (req,res)=>{
  try{
    const d=await readData();
    const c=validateCustomer(req.body);
    const isAdminBilling=req.body.adminBilling===true;
    const items=snapshotItems(d,req.body.items,isAdminBilling);
    const t=totals(items,req.body.discount,req.body.delivery);
    const inv={
      id:id("I"),
      invoiceNo:String(req.body.invoiceNo||("INV-"+String(d.invoices.length+1).padStart(5,"0"))),
      invoiceDate:String(req.body.invoiceDate||todayISO()),
      dueDate:String(req.body.dueDate||addDaysISO(req.body.invoiceDate||todayISO(),1)),
      previousPending:round(req.body.previousPending||0),
      customer:c, items, ...t, adminBilling:isAdminBilling, retailBilling:req.body.retailBilling===true, createdAt:new Date().toISOString(), updatedAt:new Date().toISOString()
    };
    // Orders are allowed to exceed stock; negative stock is intentional.
    applyStock(d,items,-1);
    const existing=d.customers.find(x=>x.mobile===c.mobile || x.name.toLowerCase()===c.name.toLowerCase());
    if(existing) Object.assign(existing,c);
    else d.customers.push({id:id("C"),...c});
    d.invoices.push(inv); await writeData(d); res.json(inv);
  }catch(e){res.status(400).json({error:e.message});}
});

app.put("/api/invoices/:id",async (req,res)=>{
  try{
    const d=await readData();
    const inv=d.invoices.find(x=>x.id===req.params.id);
    if(!inv) return res.status(404).json({error:"Invoice not found."});
    const c=validateCustomer(req.body);
    const newItems=snapshotItems(d,req.body.items,req.body.adminEdit===true);
    // Transaction-like edit: work on a deep clone and commit only after all validation succeeds.
    const work=JSON.parse(JSON.stringify(d));
    const old=work.invoices.find(x=>x.id===inv.id);
    applyStock(work,old.items,+1);       // restore old sold quantity
    const t=totals(newItems,req.body.discount,req.body.delivery);
    applyStock(work,newItems,-1);        // deduct new quantity; can go negative
    old.invoiceNo=String(req.body.invoiceNo||old.invoiceNo);
    old.invoiceDate=String(req.body.invoiceDate||old.invoiceDate);
    old.dueDate=String(req.body.dueDate||addDaysISO(old.invoiceDate,1));
    old.previousPending=round(req.body.previousPending||0);
    old.customer=c; old.items=newItems; Object.assign(old,t); old.updatedAt=new Date().toISOString();
    const existing=work.customers.find(x=>x.mobile===c.mobile || x.name.toLowerCase()===c.name.toLowerCase());
    if(existing) Object.assign(existing,c); else work.customers.push({id:id("C"),...c});
    await writeData(work); res.json(old);
  }catch(e){res.status(400).json({error:e.message});}
});

app.get("/api/deleted-invoices",async (req,res)=>{try{res.json((await readData()).deletedInvoices||[]);}catch(e){res.status(500).json({error:e.message});}});
app.delete("/api/invoices/:id",async (req,res)=>{
  const d=await readData(), index=d.invoices.findIndex(x=>x.id===req.params.id);
  if(index<0)return res.status(404).json({error:"Invoice not found."});
  const [inv]=d.invoices.splice(index,1); applyStock(d,inv.items,+1);
  inv.deletedAt=new Date().toISOString();d.deletedInvoices ||= [];d.deletedInvoices.push(inv);
  await writeData(d); res.json({ok:true,archived:true});
});
app.delete("/api/deleted-invoices/:id",async (req,res)=>{
  const d=await readData(),index=(d.deletedInvoices||[]).findIndex(x=>x.id===req.params.id);
  if(index<0)return res.status(404).json({error:"Deleted invoice not found."});
  d.deletedInvoices.splice(index,1);await writeData(d);res.json({ok:true,permanentlyDeleted:true});
});

// Admin-only full backup and restore. Export includes customer password hashes; keep files private.
app.get("/api/admin/data/export",async (req,res)=>{
  const d=await readData();
  res.setHeader("Content-Disposition", `attachment; filename=morya-agency-backup-${new Date().toISOString().slice(0,10)}.json`);
  res.json({backupVersion:1,exportedAt:new Date().toISOString(),data:d});
});
app.post("/api/admin/data/restore",async (req,res)=>{
  try{
    const incoming=req.body && (req.body.data || req.body);
    if(!incoming || !Array.isArray(incoming.products) || !Array.isArray(incoming.customers) || !Array.isArray(incoming.invoices))
      return res.status(400).json({error:"Invalid backup file. Products, customers and invoices arrays are required."});
    const restored={
      products:incoming.products,
      customers:incoming.customers,
      invoices:incoming.invoices,
      deletedInvoices:Array.isArray(incoming.deletedInvoices)?incoming.deletedInvoices:[],
      settings:incoming.settings && typeof incoming.settings==="object" ? incoming.settings : {lowStockThreshold:5}
    };
    restored.settings.lowStockThreshold=Math.max(0,num(restored.settings.lowStockThreshold??5));
    await writeData(restored);
    res.json({ok:true,products:restored.products.length,customers:restored.customers.length,invoices:restored.invoices.length});
  }catch(e){res.status(400).json({error:"Backup restore failed: "+e.message});}
});

app.get("/api/settings",async (req,res)=>{try{res.json((await readData()).settings);}catch(e){res.status(500).json({error:e.message});}});
app.put("/api/settings",async (req,res)=>{
  const d=await readData();
  d.settings={...d.settings,...req.body};
  d.settings.lowStockThreshold=Math.max(0,num(d.settings.lowStockThreshold??5));
  ["agencyName","agencyAddress","agencyMobile","agencyEmail","agencyGSTIN","terms","authorizedSignature"].forEach(k=>{if(d.settings[k]!==undefined)d.settings[k]=String(d.settings[k]);});
  await writeData(d); res.json(d.settings);
});

app.get("*",(req,res)=>res.sendFile(path.join(__dirname,"public","index.html")));
app.listen(PORT,()=>{
  console.log(`Morya Agency Billing running at http://localhost:${PORT}`);
  console.log(USE_SUPABASE ? "Storage: Supabase PostgreSQL (app_state JSONB)" : `Storage: local JSON (${DATA_FILE})`);
});
