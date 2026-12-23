-- Pay can be configured before vehicle details are known.
ALTER TABLE legalflow.field_rates
 ALTER COLUMN hourly DROP NOT NULL,
 ALTER COLUMN mileage DROP NOT NULL,
 ALTER COLUMN mpg DROP NOT NULL,
 ALTER COLUMN gallon DROP NOT NULL,
 ALTER COLUMN vehicle DROP NOT NULL;
