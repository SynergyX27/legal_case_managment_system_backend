# Full case field placeholder catalog

Open Document Studio → Document automation → Templates → New Word template → Insert placeholder. Search by label/code or choose a category. The server supplies the authorized catalog; custom fields are loaded dynamically. All previous placeholder codes remain valid.

Amounts are rendered in USD with two decimals (without a currency sign). Paid, cleared and remaining balance use the same paid-invoice allocation as case files. Dates use YYYY-MM-DD. Staff, manager and workspace fields display names, not internal IDs. Customers cannot select internal notes or service instructions; employees require financial permission for financial fields.

Attachments, comments, raw internal IDs, activity history and related assignment/invoice records are not scalar case fields. Original-case writeback remains restricted to the previously supported validated fields; new placeholder values can be overridden for document generation without modifying the underlying case.

## Built-in fields

### Case details

| Code | Label |
| --- | --- |
| `(@ref_id)` | REF ID# |
| `(@ref)` | REF CL# (client reference) |
| `(@tscne)` | Case number |
| `(@attorney)` | Attorney |
| `(@plaintiff)` | Plaintiff |
| `(@title)` | Case title |
| `(@case_type)` | Case type |
| `(@case_description)` | Case description |
| `(@case_status)` | Case status |
| `(@priority)` | Priority |
| `(@court)` | Court |
| `(@jurisdiction)` | Jurisdiction |
| `(@created_date)` | Case created date |
| `(@updated_date)` | Case updated date |

### Customer

| Code | Label |
| --- | --- |
| `(@client_name)` | Assigned customer / client name |
| `(@client_company)` | Client company |
| `(@client_email)` | Client email |
| `(@client_phone)` | Client phone |
| `(@client_address)` | Client address |
| `(@client_status)` | Client status |
| `(@community_workspace)` | Community workspace |

### Property & tenant

| Code | Label |
| --- | --- |
| `(@community)` | Apartment community |
| `(@neighborhood)` | Neighborhood |
| `(@property_type)` | Property type |
| `(@unit)` | Suite / Unit # |
| `(@square_feet)` | SF (square feet) |
| `(@znme)` | Tenant / resident name |
| `(@resident_phone)` | Resident phone |
| `(@address)` | Tenant / property address |
| `(@county)` | County |
| `(@city)` | City |
| `(@state)` | Property state |
| `(@zip)` | ZIP code |
| `(@notes)` | Additional notes |

### Financials

| Code | Label |
| --- | --- |
| `(@money_owed)` | Original case balance (USD) |
| `(@paid_amount)` | Paid amount (USD) |
| `(@amount_cleared)` | Amount cleared (USD) |
| `(@balance_owed)` | Remaining balance owed (USD) |
| `(@monthly_rent)` | Monthly rent (USD) |
| `(@last_payment_date)` | Last rental payment date |

### Data / service

| Code | Label |
| --- | --- |
| `(@service_date)` | Setout / service date |
| `(@service_time)` | Setout / service time |
| `(@assigned_staff)` | Assigned / responsible staff |
| `(@case_manager)` | Case manager |
| `(@service_location)` | Service location |
| `(@service_instructions)` | Service instructions |

### Visit details

| Code | Label |
| --- | --- |
| `(@vis_lo)` | VIS - LO |
| `(@vis_to)` | VIS - TO |
| `(@vis_ri)` | VIS - RI (Visual Repair Item) |
| `(@locs)` | LOCS |
| `(@lbx)` | LBX |

### System

| Code | Label |
| --- | --- |
| `(@dtxc)` | Current date |

### Manual fields

| Code | Label |
| --- | --- |
| `(@recipient_email)` | Recipient email (manual value) |

Deploy backend first, then frontend. No new database migration is necessary if migration 068 was already applied. The existing migration is included in the full backend archive. Mobile is unchanged.
