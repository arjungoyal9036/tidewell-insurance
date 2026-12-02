-- Auto-approve threshold re-based for INR: refer applications above ₹1 crore sum insured.
UPDATE underwriting_rules SET rules = jsonb_set(rules, '{maxAutoApproveSumInsured}', '1000000000'::jsonb), updated_at = now() WHERE id = 1;
