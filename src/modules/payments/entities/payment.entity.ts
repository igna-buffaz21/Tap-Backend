export class Payment {
  id!: number;
  sale_id!: number;
  amount!: number;
  status!: string;
  mercadopago_order_id?: string | null;
  created_at!: Date;
  updated_at!: Date;
}
