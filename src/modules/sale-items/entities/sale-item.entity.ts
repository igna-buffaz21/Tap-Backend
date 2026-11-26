export class SaleItem {
  id!: number;
  sale_id!: number;
  product_id!: number;
  product_name?: string | null;
  rfid_epcs?: string[] | null;
  quantity!: number;
  unit_price!: number;
  subtotal!: number;
  created_at!: Date;
}
