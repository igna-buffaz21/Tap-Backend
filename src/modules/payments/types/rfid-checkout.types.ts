import type { Product } from '../../products/entities/product.entity';

export interface RfidCheckout {
  cart_detected_at: Date | null;
  accredited_at: Date | null;
  duration_seconds: number | null;
  payment_id: number;
  sale_id: number;
  branch_id: number;
  created_by: number;
  sale_status: string;
  payment_status: string;
  amount: string;
  items: Array<{
    product_id: number;
    quantity: number;
    unit_price: number;
    subtotal: number;
    rfid_epcs: string[];
    product: Product;
  }>;
}
