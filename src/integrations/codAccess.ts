import type { DatabaseSync } from 'node:sqlite';
import type { AppConfig } from '../types.ts';

// Never treat the presence of a phone in a Shopify preview as authorization.
export function customerOrder(db:DatabaseSync, config:AppConfig, phone:string, orderId?:string) {
  if (!config.verifiedSender || config.mode!=='live' || !config.stagingRecipient) return false;
  return !!db.prepare(`SELECT 1 FROM cod_orders c JOIN orders o ON o.id=c.order_id
    WHERE o.phone=? AND o.shopify_order_id=c.shopify_id AND (? IS NULL OR o.id=?)
    AND EXISTS (SELECT 1 FROM messages m WHERE m.order_id=o.id AND m.direction='OUTBOUND'
      AND m.template_name='order_confirmation_v1' AND m.external_message_id IS NOT NULL)
    LIMIT 1`).get(phone,orderId??null,orderId??null);
}

export function canAcknowledge(db:DatabaseSync, config:AppConfig, phone:string, id:string) {
  return config.stagingRecipient===phone ||
    (customerOrder(db,config,phone,id) && !!db.prepare(`SELECT 1 FROM cod_orders c
      JOIN cod_switch s USING(generation) WHERE s.enabled_since>0 AND c.order_id=?
      AND NOT EXISTS (SELECT 1 FROM cod_opt_out WHERE phone=?)`).get(id,phone));
}
