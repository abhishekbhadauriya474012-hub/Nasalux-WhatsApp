import { DatabaseSync } from 'node:sqlite';
import { statSync } from 'node:fs';
import { SHOP_DOMAIN, ShopifyReader, ShopifyProblem, safeProblem, type Summary } from './shopifyClient.ts';
import { loadCredentials, vaultPath } from './shopifyVault.ts';
import { initDryRun, updateDryRun, previewPlan, resolveOrderPhone, classify } from './shopifyDryRun.ts';

const day=86_400_000;
const istOffset=330*60_000;
export type OrderPeriod='today'|'yesterday'|'last7';
// Nasalux's Shopify Orders card uses SINCE startOfDay(-7d) UNTIL today in IST.
function orderWindow(now:number, period:OrderPeriod) {
  const today=Math.floor((now+istOffset)/day)*day-istOffset;
  const from=today-(period==='today'?0:period==='yesterday'?1:7)*day;
  return {from,until:period==='yesterday'?today:today+day};
}
const interval=10_000;
const overlap=120_000;
type Source = () => { key:string; reader:Pick<ShopifyReader,'page'> & Partial<Pick<ShopifyReader,'codDetails'|'orderPhones'>> } | null;
function windowsSource() {
  const file=vaultPath();
  const info=statSync(file,{throwIfNoEntry:false});
  if (!info) return null;
  return {key:info.mtimeMs+'-'+info.ino,reader:new ShopifyReader(()=>loadCredentials(file))};
}

// This mirror never calls createOrder, the WhatsApp outbox or a fulfillment adapter.
// It has its own database and no raw webhook or customer contact fields.
export class ShopifySync {
  private checkCod?:()=>Promise<void>;
  onCodCheck(fn?:()=>Promise<void>) { this.checkCod=fn; }
  fresh() {
    return !this.stopped && this.status==='connected' && this.lastSuccess!==null &&
      this.now()>=this.lastSuccess && this.now()-this.lastSuccess<90_000;
  }
  codCandidates(since:number) {
    if(!this.db || this.status!=='connected' || this.stopped) return [];
    return this.db.prepare(`SELECT summary FROM shopify_summary
      WHERE json_extract(summary,'$.created') > ? AND json_extract(summary,'$.created') <= ?
      ORDER BY json_extract(summary,'$.created'),id`).all(since,this.now()).map(r=>JSON.parse(String(r.summary)) as Summary)
        .filter(order=>classify(order)==='Preview');
  }
  hasSummaries() {
    if(!this.db || this.status!=='connected' || this.stopped) return false;
    return !!this.db.prepare("SELECT 1 FROM shopify_summary WHERE json_extract(summary,'$.test')=0 LIMIT 1").get();
  }
  findSummaryByName(name:string) {
    if(!this.db || this.status!=='connected' || this.stopped) return null;
    const row=this.db.prepare("SELECT summary FROM shopify_summary WHERE json_extract(summary,'$.name')=? AND json_extract(summary,'$.test')=0 LIMIT 1").get(name);
    return row ? JSON.parse(String(row.summary)) as Summary : null;
  }
  visibilitySummaries(cutoff:number, includeNames:string[]=[]) {
    if(!this.db || this.status!=='connected' || this.stopped) return [];
    const now=this.now();
    const placeholders=includeNames.length?includeNames.map(()=>'?').join(','):'';
    const nameClause=placeholders?` OR json_extract(summary,'$.name') IN (${placeholders})`:'';
    const sql=`SELECT summary FROM shopify_summary
      WHERE json_extract(summary,'$.test')=0
        AND ((json_extract(summary,'$.created') > ? AND json_extract(summary,'$.created') <= ?)${nameClause})
      ORDER BY json_extract(summary,'$.created') ASC, id ASC`;
    const rows=this.db.prepare(sql).all(cutoff, now, ...includeNames);
    return rows.map(r=>JSON.parse(String(r.summary)) as Summary);
  }
  async codDetails(id:string) {
    const reader=this.session?.reader;
    if(!reader?.codDetails || this.status!=='connected'||this.stopped) throw new ShopifyProblem('OFFLINE');
    return reader.codDetails(id);
  }
  private db?:DatabaseSync;
  private file:string;
  private source:Source;
  private now:()=>number;
  private session:ReturnType<Source>=null;
  private timer?:ReturnType<typeof setTimeout>;
  private running?:Promise<void>;
  private stopped=false;
  private failures=0;
  private lastSuccess:number|null=null;
  private previewStart:number|null=null;
  private status:'setup'|'syncing'|'connected'|'error'='setup';
  private error:string|null=null;

  constructor(file:string, source:Source=windowsSource, now=Date.now) {
    this.file=file;
    this.source=source;
    this.now=now;
  }

  start() {
    if(this.stopped || this.timer || this.running) return;
    const cycle=async()=>{
      await this.sync();
      if (!this.stopped) {
        this.timer=setTimeout(cycle, Math.min(300_000, interval*2**Math.min(4,this.failures)));
        this.timer.unref();
      }
    };
    void cycle();
  }

  sync() {
    if(this.stopped) return Promise.resolve();
    if(!this.running) this.running=this.update().catch(err=>{
      this.status='error';
      this.error=safeProblem(err);
      this.failures++;
    }).finally(()=>{this.running=undefined;});
    return this.running;
  }

  private async update() {
    const source=this.source();
    if(!source) {
      this.session=null;
      this.status='setup';
      this.error=null;
      this.failures=0;
      this.lastSuccess=null;
      return;
    }
    if(this.session?.key!==source.key) {
      this.session=source;
      this.status='syncing';
      this.lastSuccess=null;
    }
    if(!this.db) {
      const db=new DatabaseSync(this.file);
      try {
        db.exec(`PRAGMA busy_timeout=1500;
          CREATE TABLE IF NOT EXISTS shopify_summary(
            id TEXT PRIMARY KEY, updated INTEGER NOT NULL, summary TEXT NOT NULL);
          CREATE INDEX IF NOT EXISTS shopify_recent ON shopify_summary(updated DESC,id);
          CREATE INDEX IF NOT EXISTS shopify_placed ON shopify_summary(json_extract(summary,'$.created') DESC,id);
          CREATE TABLE IF NOT EXISTS shopify_cursor(store TEXT PRIMARY KEY, checked INTEGER NOT NULL);`);
        initDryRun(db);
        this.db=db;
      } catch(e) { db.close(); throw e; }
    }
    const db=this.db;
    const start=this.now();
    const floor=orderWindow(start,'last7').from;
    // The previous rolling cache may have skipped the first morning. Refill once
    // and mark the migration complete only with the final page's checkpoint.
    const refill=db.prepare('PRAGMA user_version').get()?.user_version===0;
    const last=refill?0:Number(db.prepare('SELECT checked FROM shopify_cursor WHERE store=?').get(SHOP_DOMAIN)?.checked || 0);
    // Checkpoint only complete scans. Replay two minutes on every incremental pass.
    const from=last>start ? floor : Math.max(floor,last-overlap);
    const filter="updated_at:>='"+new Date(from).toISOString()+"'";
    const upsert=db.prepare(`INSERT INTO shopify_summary(id,updated,summary) VALUES(?,?,?)
      ON CONFLICT(id) DO UPDATE SET updated=excluded.updated,summary=excluded.summary
      WHERE excluded.updated>=shopify_summary.updated`);
    let cursor:string|null=null;
    const seen=new Set<string>();
    do {
      const page=await this.session.reader.page(filter,cursor);
      if(this.stopped) return;
      cursor=page.next;
      if(cursor && seen.has(cursor)) throw new ShopifyProblem('REPEATED_CURSOR');
      if(cursor) seen.add(cursor);
      db.exec('BEGIN IMMEDIATE');
      try {
        for(const item of page.orders) {
          if(item.updated>=floor) upsert.run(item.id,item.updated,JSON.stringify(item));
        }
        if(!cursor) {
          db.prepare('DELETE FROM shopify_summary WHERE updated<?').run(floor);
          this.previewStart=updateDryRun(db,SHOP_DOMAIN,this.now());
          db.prepare('INSERT OR REPLACE INTO shopify_cursor(store,checked) VALUES(?,?)').run(SHOP_DOMAIN,start);
          if(refill) db.exec('PRAGMA user_version=1');
        }
        db.exec('COMMIT');
      } catch(e) { db.exec('ROLLBACK'); throw e; }
    } while(cursor);
    this.lastSuccess=this.now();
    this.status='connected';
    this.failures=0;
    this.error=null;
    await this.checkCod?.();
    await this.checkContacts();
  }

  private async checkContacts() {
    const db=this.db,reader=this.session?.reader;
    if(this.stopped||!db||!reader?.orderPhones) return;
    const pending=db.prepare(`SELECT id,updated FROM shopify_preview JOIN shopify_summary USING(id)
      LEFT JOIN shopify_contact_check USING(id)
      WHERE reason='Preview' AND (version IS NULL OR consent IS NULL OR retry_at<=?)
      ORDER BY version IS NULL DESC,previewed DESC LIMIT 50`).all(this.now());
    if(!pending.length) return;
    let found:Awaited<ReturnType<ShopifyReader['orderPhones']>>=[];
    let failure='Rechecking';
    try { found=await reader.orderPhones(pending.map(row=>String(row.id))); }
    catch(err) {failure='Phone lookup · '+safeProblem(err);}
    if(this.stopped) return;
    const save=db.prepare('INSERT OR REPLACE INTO shopify_contact_check(id,version,result,retry_at,consent) VALUES(?,?,?,?,?)');
    for(const row of pending) {
      const match=found.find(n=>n.id===row.id && n.updated===row.updated);
      const result=match?resolveOrderPhone(match.phones).reason:failure;
      save.run(row.id,row.updated,result,match?null:this.now()+60_000,match?.consent??'Unknown');
    }
  }

  snapshot(offset=0,period:OrderPeriod='last7') {
    const now=this.now();
    const {from,until}=orderWindow(now,period);
    const base={domain:SHOP_DOMAIN,status:this.status,error:this.error,lastSuccess:this.lastSuccess,offset,period,from,until};
    if(!this.db || this.status!=='connected' || this.stopped) return {...base,total:0,orders:[]};
    // Update timestamps are only for synchronization. Payment and cancellation overlap.
    const selection=`FROM shopify_summary LEFT JOIN shopify_preview USING(id)
      LEFT JOIN shopify_contact_check USING(id) WHERE json_extract(summary,'$.created')>=?
      AND json_extract(summary,'$.created')<? AND json_extract(summary,'$.test')=0`;
    const counts=this.db.prepare(`SELECT count(*) AS total,
      count(*) FILTER (WHERE json_extract(summary,'$.cod')=1) AS cod,
      count(*) FILTER (WHERE json_extract(summary,'$.cod')=0 AND json_extract(summary,'$.financial')='PAID') AS prepaid,
      count(*) FILTER (WHERE json_extract(summary,'$.cancelled')=1) AS cancelled,
      count(reason) AS reviewed, count(*) FILTER (WHERE reason='Preview') AS previews,
      count(*) FILTER (WHERE reason='Preview' AND result IN ('Order phone','Shipping phone','Billing phone')) AS found,
      count(*) FILTER (WHERE reason='Preview' AND result IN ('Order phone','Shipping phone','Billing phone') AND consent='Yes') AS opted
      ${selection}`).get(from,until) as {total:number;cod:number;prepaid:number;cancelled:number;reviewed:number;previews:number;found:number;opted:number};
    const orders=this.db.prepare(`SELECT summary,reason,previewed,result,consent ${selection}
      ORDER BY json_extract(summary,'$.created') DESC,id LIMIT 25 OFFSET ?`)
      .all(from,until,offset).map(r=>{
        const order=JSON.parse(String(r.summary)) as Summary;
        const plan=previewPlan(String(r.reason??'Historical'),r.previewed===null?null:Number(r.previewed),now);
        const contact=plan.reason==='Preview'?String(r.result??'Checking phone'):null;
        return {...order,plan,contact,consent:r.consent??'Unknown'};
      });
    const dryRun={started:this.previewStart,phoneVerified:false,optInVerified:false,sending:false};
    const contactChecks={found:counts.found,review:counts.previews-counts.found};
    return {...base,...counts,dryRun,orders,contactChecks};
  }

  stop() {
    this.stopped=true;
    this.checkCod=undefined;
    clearTimeout(this.timer);
    this.session=null;
    this.db?.close();
    this.db=undefined;
  }
}
