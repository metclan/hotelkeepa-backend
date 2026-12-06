import { Router } from "express";
import {
  createCustomer,
  fetchCustomers,
  updateCustomer,
} from "../../controllers/customer.controller.js";
import { fetchGuestProfile } from "../../controllers/guest-profile.controller.js";
import { requirePermission } from "../../middleware/middleware.js";

const router = Router();
router.get("/", requirePermission("guests:view"), fetchCustomers);
router.post("/", requirePermission("guests:create"), createCustomer);

router.get("/:id/profile", requirePermission("guests:view"), fetchGuestProfile);
router.patch("/:id", requirePermission("guests:view", "guests:edit"), updateCustomer);

export { router as customerRouter };
