# ODI dashboard: BigQuery setup guide

Flow: browser page -> Cloud Run service (this code) -> BigQuery.
The page calls /api/dashboard. The service signs in to BigQuery as a service account. No key file, no password.

Replace these values in every command below:
- PROJECT_ID  : your Google Cloud project ID (not the name)
- REGION      : where to run the service, e.g. asia-south1 (match your dataset region if you can)
- BQ_LOCATION : your dataset location, e.g. US, EU, asia-south1
- DATASET     : cricket_dataset (change if different)

Use Cloud Shell (the >_ icon at the top right of console.cloud.google.com). Everything below runs there.

## 1. Choose the project and enable APIs

    gcloud config set project PROJECT_ID
    gcloud services enable bigquery.googleapis.com run.googleapis.com \
      cloudbuild.googleapis.com artifactregistry.googleapis.com

## 2. Create the service account (read-only on BigQuery)

    gcloud iam service-accounts create dashboard-api --display-name="Dashboard API"

    # may run queries
    gcloud projects add-iam-policy-binding PROJECT_ID \
      --member="serviceAccount:dashboard-api@PROJECT_ID.iam.gserviceaccount.com" \
      --role="roles/bigquery.jobUser"

Now let it read only your dataset. In the console:
BigQuery -> your project -> cricket_dataset -> Sharing -> Permissions -> Add principal
- Principal: dashboard-api@PROJECT_ID.iam.gserviceaccount.com
- Role: BigQuery Data Viewer

(Quicker but broader: grant roles/bigquery.dataViewer on the whole project with the same command as above.)

## 3. Fix the data first

player_dim has 10 players but the ranking has 14. Add rows for:
Shai Hope (West Indies), Babar Azam (Pakistan), Kusal Mendis (Sri Lanka), Salman Agha (Pakistan).
Names and countries must match the ranking table exactly.

Column types the SQL expects:
- tier_dim: rank_from INT64, rank_to INT64, rank_tier STRING, tier_order INT64
- points_band_dim: points_from INT64, points_to INT64, points_band STRING, band_order INT64
- player_dim: date_of_birth DATE, is_wicketkeeper BOOL (other columns STRING)
- country_dim: all STRING except test_status_year and odi_debut_year (INT64)
The ranking table can have rank and points as text or numbers; the SQL handles both.

## 4. Upload this folder and deploy

In Cloud Shell: three-dot menu -> Upload -> upload the zip, then:

    unzip odi-dashboard-api.zip
    cd odi-dashboard-api

    gcloud run deploy odi-dashboard \
      --source . \
      --region REGION \
      --service-account dashboard-api@PROJECT_ID.iam.gserviceaccount.com \
      --set-env-vars PROJECT_ID=PROJECT_ID,DATASET=cricket_dataset,BQ_LOCATION=BQ_LOCATION \
      --allow-unauthenticated

Say yes if it asks to create an Artifact Registry repository.
For a private service, use --no-allow-unauthenticated instead of --allow-unauthenticated.

If the build fails with a permission error, run this and deploy again:

    PN=$(gcloud projects describe PROJECT_ID --format='value(projectNumber)')
    gcloud projects add-iam-policy-binding PROJECT_ID \
      --member="serviceAccount:${PN}-compute@developer.gserviceaccount.com" \
      --role="roles/cloudbuild.builds.builder"

## 5. Test

The deploy prints a Service URL. Open it. You should see "Connected. 14 players from 7 countries".
Or in Cloud Shell:

    curl SERVICE_URL/api/dashboard | head -c 600

If it says "Not connected", turn on debug and read the error:

    gcloud run services update odi-dashboard --region REGION --update-env-vars DEBUG=1
    gcloud run services logs read odi-dashboard --region REGION --limit 30

Common causes: wrong BQ_LOCATION, service account missing Data Viewer on the dataset, a table name typo,
or a column type that does not match step 3.

## 6. Budget alert

Console -> Billing -> Budgets & alerts -> Create budget -> $5, email at 50% and 100%.

## 7. Updating later

Edit the files and run the same gcloud run deploy command again. New ranking data needs no redeploy:
load it into the BigQuery table and the page shows it within CACHE_SECONDS (default 300 seconds).
