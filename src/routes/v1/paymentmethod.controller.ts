import { Router } from "express";
import {
  createPaymentMethod,
  fetchPaymentMethodById,
  fetchPaymentMethods,
  updatePaymentMethod,
} from "../../controllers/paymentmethods.controller.js";

const router = Router();

// Payment method routes
router.get("/", fetchPaymentMethods);
router.post("/", createPaymentMethod);
router.get("/:id", fetchPaymentMethodById);
router.put("/:id", updatePaymentMethod);

export { router as paymentMethodsRouter };
