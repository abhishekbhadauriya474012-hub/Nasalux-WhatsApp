// Read-only client. No arbitrary GraphQL, redirect targets, or store names from requests.
export const SHOP_DOMAIN = 'feb6kk-0j.myshopify.com';
export const SHOP_VERSION = '2026-10';
const root = 'https://' + SHOP_DOMAIN + '/admin/';
export type Credentials = { clientId: string; clientSecret: string };
export class ShopifyProblem extends Error {}
export function safeProblem(err: unknown) {
  return err instanceof ShopifyProblem ? err.message : 'LOCAL_ERROR';
}

const orderQuery = `query NasaluxOrders($after: String, $filter: String!, $limit: Int!) {
  currentAppInstallation { accessScopes { handle } }
  shop { myshopifyDomain }
  orders(first: $limit, after: $after, sortKey: UPDATED_AT, query: $filter) {
    pageInfo { hasNextPage endCursor }
    nodes {
      id name createdAt updatedAt cancelledAt test displayFinancialStatus
      displayFulfillmentStatus paymentGatewayNames
      currentTotalPriceSet { shopMoney { amount currencyCode } }
    }
  }
}`;

export type Summary = {
  id: string; name: string; created: number; updated: number; cancelled: boolean; test: boolean;
  financial: string; fulfillment: string; cod: boolean; amount: string; currency: string;
};
export function whatsappConsent(attrs:unknown):'Yes'|'No'|'Unknown' {
  if(!Array.isArray(attrs)) return 'Unknown';
  const values=attrs.filter(a=>a?.key==='whatsapp_sms_consent').map(a=>String(a.value).trim().toLowerCase());
  if(values.includes('no')) return 'No';
  return values.length===1 && values[0]==='yes'?'Yes':'Unknown';
}
function summary(n: any): Summary {
  const money = n?.currentTotalPriceSet?.shopMoney;
  if (!n || !/^gid:\/\/shopify\/Order\/\d+$/.test(n.id) || typeof n.name !== 'string' ||
      !Number.isFinite(Date.parse(n.createdAt)) || !Number.isFinite(Date.parse(n.updatedAt)) ||
      typeof n.test !== 'boolean' || !Array.isArray(n.paymentGatewayNames) ||
      typeof n.displayFulfillmentStatus !== 'string' || !/^[A-Z]{3}$/.test(money?.currencyCode) ||
      !/^\d+(\.\d+)?$/.test(money?.amount) ||
      !(n.cancelledAt === null || Number.isFinite(Date.parse(n.cancelledAt)))) {
    throw new ShopifyProblem('ORDER_FORMAT');
  }
  return {
    id:n.id, name:n.name, created:Date.parse(n.createdAt), updated:Date.parse(n.updatedAt),
    cancelled:n.cancelledAt !== null, test:n.test, financial:n.displayFinancialStatus ?? 'UNKNOWN',
    fulfillment:n.displayFulfillmentStatus, amount:String(money.amount), currency:money.currencyCode,
    cod:n.paymentGatewayNames.some((v: string) => /\b(cod|cash[ _-]+on[ _-]+delivery)\b/i.test(v))
  };
}

type Token = { value: string; renewAt: number };

export class ShopifyReader {
  private token?: Token;
  private refreshing?: Promise<Token>;
  private load: () => Promise<Credentials>;
  private transport: typeof fetch;
  private now: () => number;
  constructor(load: () => Promise<Credentials>, transport = fetch, now = Date.now) {
    this.load = load;
    this.transport = transport;
    this.now = now;
  }

  private async post(path: string, headers: Record<string,string>, body: string) {
    try {
      return await this.transport(root + path, {
        method:'POST', redirect:'error', headers, body, signal:AbortSignal.timeout(20_000)
      });
    } catch (err) {
      if (err instanceof ShopifyProblem && /^(LOGIN|GRAPHQL)_(TIMEOUT|BINDING|DNS|TLS|NETWORK)$/.test(err.message)) throw err;
      throw new ShopifyProblem('NETWORK');
    }
  }

  private async issue(): Promise<Token> {
    const {clientId,clientSecret} = await this.load();
    if (![clientId,clientSecret].every(v => typeof v === 'string' && /^[a-zA-Z0-9_-]{16,256}$/.test(v)))
      throw new ShopifyProblem('CHECK_INPUT');
    const start = this.now();
    const res = await this.post('oauth/access_token', {'Content-Type':'application/x-www-form-urlencoded'},
      new URLSearchParams({grant_type:'client_credentials',client_id:clientId,client_secret:clientSecret}).toString());
    if (!res.ok) throw new ShopifyProblem('LOGIN_HTTP_' + res.status);
    const t = await res.json().catch(() => null) as any;
    if (typeof t?.access_token !== 'string' || !t.access_token || !Number.isFinite(t.expires_in) || t.expires_in<=0)
      throw new ShopifyProblem('TOKEN_FORMAT');
    const ttl = t.expires_in * 1000;
    return {value:t.access_token, renewAt:start + ttl - Math.min(300_000,ttl/5)};
  }

  private async access() {
    if (this.token && this.token.renewAt > this.now()) return this.token;
    if (!this.refreshing) this.refreshing = this.issue().then(t => this.token=t)
      .finally(() => { this.refreshing=undefined; });
    return this.refreshing;
  }

  private async read(query:string, variables:Record<string,unknown>) {
    const body = JSON.stringify({query, variables});
    for (let attempt=0; attempt<2; ++attempt) {
      const token = await this.access();
      const res = await this.post('api/'+SHOP_VERSION+'/graphql.json',
        {'Content-Type':'application/json','X-Shopify-Access-Token':token.value},body);
      if (res.status === 401) {
        if (this.token === token) this.token = undefined;
        if (!attempt) continue;
      }
      if (!res.ok) throw new ShopifyProblem('ORDERS_HTTP_'+res.status);
      const answer = await res.json().catch(() => null) as any;
      if (answer?.errors?.length) {
        if (answer.errors.some((e:any) => e.extensions?.code === 'THROTTLED')) throw new ShopifyProblem('THROTTLED');
        if (answer.errors.some((e:any) => /protected customer|not approved/i.test(e.message))) throw new ShopifyProblem('CHECK_DATA_APPROVAL');
        throw new ShopifyProblem('CHECK_GRAPHQL_ACCESS');
      }
      const d = answer?.data;
      if (d?.shop?.myshopifyDomain?.toLowerCase() !== SHOP_DOMAIN) throw new ShopifyProblem('CHECK_SHOP');
      if (!d.currentAppInstallation?.accessScopes?.some((s:any) => s.handle==='read_orders'||s.handle==='write_orders'))
        throw new ShopifyProblem('CHECK_SCOPE');
      return d;
    }
    throw new ShopifyProblem('CHECK_LOGIN');
  }

  async page(filter:string, after:string|null=null, limit=50) {
    const d=await this.read(orderQuery,{filter,after,limit});
    const page=d.orders?.pageInfo;
    if(typeof page?.hasNextPage!=='boolean'||!Array.isArray(d.orders.nodes)||
      (page.hasNextPage && (typeof page.endCursor!=='string'||!page.endCursor)))
      throw new ShopifyProblem('PAGE_FORMAT');
    return {orders:d.orders.nodes.map(summary) as Summary[],next:page.hasNextPage?String(page.endCursor):null};
  }

  // Read-only desk projection. This feed is never used for message eligibility.
  async deskPage(filter:string, after:string|null) {
    const query=orderQuery.replace('NasaluxOrders','DeskOrders')
      .replace('sortKey: UPDATED_AT','sortKey: UPDATED_AT, reverse: true')
      .replace('id name createdAt',`phone shippingAddress { name phone } billingAddress { name phone }
        customAttributes { key value }
        lineItems(first: 5) { pageInfo { hasNextPage } nodes { title currentQuantity } }
        id name createdAt`);
    const d=await this.read(query,{filter,after,limit:40});
    const page=d.orders?.pageInfo;
    if(typeof page?.hasNextPage!=='boolean'||!Array.isArray(d.orders.nodes)||
      (page.hasNextPage && (!page.endCursor||typeof page.endCursor!=='string'||page.endCursor===after)))
      throw new ShopifyProblem('PAGE_FORMAT');
    const orders=d.orders.nodes.map((n:any)=>({
      order:summary(n), phones:[n.phone,n.shippingAddress?.phone,n.billingAddress?.phone],
      customerName:n.shippingAddress?.name?.trim()||n.billingAddress?.name?.trim()||'Customer',
      consent:whatsappConsent(n.customAttributes),
      items:n.lineItems.nodes.map((i:any)=>({title:i.title,qty:i.currentQuantity})),
      partial:n.lineItems.pageInfo.hasNextPage
    }));
    return {orders,next:page.hasNextPage?String(page.endCursor):null};
  }

  // Inspect only new pending COD orders. Do not add raw phone numbers to summaries.
  async orderPhones(ids:string[]) {
    const d=await this.read(`query CheckOrderPhones($ids:[ID!]!) {
      currentAppInstallation { accessScopes { handle } }
      shop { myshopifyDomain }
      nodes(ids:$ids) { ... on Order { id updatedAt phone shippingAddress { phone } billingAddress { phone } customAttributes { key value } } }
    }`,{ids});
    if(!Array.isArray(d.nodes)) throw new ShopifyProblem('PAGE_FORMAT');
    return d.nodes.filter((n:any)=>n && ids.includes(n.id)).map((n:any)=>({
      id:String(n.id),updated:Date.parse(n.updatedAt),
      consent:whatsappConsent(n.customAttributes),phones:[n.phone,n.shippingAddress?.phone,n.billingAddress?.phone]
    })) as {id:string;updated:number;consent:ReturnType<typeof whatsappConsent>;phones:(string|null|undefined)[]}[];
  }

  // Always read current payment, consent and phone at the point of sending.
  async codDetails(id:string) {
    // Use the order's addresses. Reading a separate Customer profile needs read_customers.
    const d=await this.read(`query CodOrder($id:ID!) {
      currentAppInstallation { accessScopes { handle } }
      shop { myshopifyDomain }
      order(id:$id) {
        id name createdAt updatedAt cancelledAt test displayFinancialStatus
        displayFulfillmentStatus paymentGatewayNames currentTotalPriceSet { shopMoney { amount currencyCode } }
        phone shippingAddress { name phone } billingAddress { name phone } customAttributes { key value }
        lineItems(first:20) { pageInfo { hasNextPage } nodes {
          title currentQuantity originalUnitPriceSet { shopMoney { amount } }
        } }
      }
    }`,{id});
    const n=d.order;
    const order=summary(n);
    if(order.id!==id || n.lineItems?.pageInfo?.hasNextPage!==false || !Array.isArray(n.lineItems.nodes))
      throw new ShopifyProblem('ORDER_FORMAT');
    const items=n.lineItems.nodes.filter((i:any)=>i.currentQuantity>0).map((i:any)=>({
      title:String(i.title??'').replace(/\s+/g,' ').trim(),qty:i.currentQuantity,
      priceInr:Number(i.originalUnitPriceSet?.shopMoney?.amount)
    })) as {title:string;qty:number;priceInr:number}[];
    const customerName=
      (typeof n.shippingAddress?.name==='string'?n.shippingAddress.name.trim():'') ||
      (typeof n.billingAddress?.name==='string'?n.billingAddress.name.trim():'') ||
      'Customer';
    return {order,phones:[n.phone,n.shippingAddress?.phone,n.billingAddress?.phone] as (string|null|undefined)[],items,
      consent:whatsappConsent(n.customAttributes),customerName};
  }
}
