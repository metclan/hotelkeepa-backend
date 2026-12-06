import { Router } from "express";
import {
  createCustomer,
  fetchCustomers,
  deleteCustomer,
  updateCustomer,
} from "../../controllers/customer.controller.js";
import { fetchGuestProfile } from "../../controllers/guest-profile.controller.js";
import { requirePermission } from "../../middleware/middleware.js";

const router = Router();
router.get("/", requirePermission("guests:view"), fetchCustomers);
router.post("/", requirePermission("guests:create"), createCustomer);

router.get("/:id/profile", requirePermission("guests:view"), fetchGuestProfile);
router.patch("/:id", requirePermission("guests:view", "guests:edit"), updateCustomer);
router.delete("/:id", requirePermission("guests:delete"), deleteCustomer);

export { router as customerRouter };
